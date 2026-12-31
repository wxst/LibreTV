import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

function extractFunction(source, name) {
  const markers = [`async function ${name}(`, `function ${name}(`];
  let start = -1;
  for (const marker of markers) {
    const idx = source.indexOf(marker);
    if (idx >= 0 && (start < 0 || idx < start)) start = idx;
  }
  assert.ok(start >= 0, `function ${name} not found`);
  const parenStart = source.indexOf('(', start);
  let pDepth = 0;
  let parenEnd = -1;
  for (let i = parenStart; i < source.length; i++) {
    if (source[i] === '(') pDepth++;
    else if (source[i] === ')') {
      pDepth--;
      if (pDepth === 0) { parenEnd = i; break; }
    }
  }
  const braceStart = source.indexOf('{', parenEnd >= 0 ? parenEnd + 1 : start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed function ${name}`);
}

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() { return map.size; },
    key: i => Array.from(map.keys())[i] ?? null,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
    map
  };
}

function makeMiniEl(tag = 'div') {
  const classes = new Set();
  const children = [];
  const listeners = new Map();
  let innerHtml = '';
  const el = {
    tagName: tag.toUpperCase(),
    dataset: {},
    style: {},
    hidden: false,
    textContent: '',
    children,
    parentElement: null,
    attributes: {},
    get innerHTML() { return innerHtml; },
    set innerHTML(val) {
      innerHtml = String(val);
      // Light support for querySelector in switch modal tests
      el._parsedVersionTag = null;
    },
    className: '',
    classList: {
      add: (...c) => c.forEach(x => classes.add(x)),
      remove: (...c) => c.forEach(x => classes.delete(x)),
      contains: c => classes.has(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) { classes.delete(c); return false; }
          classes.add(c); return true;
        }
        if (force) classes.add(c); else classes.delete(c);
        return Boolean(force);
      }
    },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k] ?? null; },
    append(...nodes) { nodes.forEach(n => this.appendChild(n)); },
    appendChild(node) {
      node.parentElement = el;
      children.push(node);
      return node;
    },
    prepend(node) {
      node.parentElement = el;
      children.unshift(node);
      return node;
    },
    insertBefore(node, ref) {
      const existing = children.indexOf(node);
      if (existing >= 0) children.splice(existing, 1);
      node.parentElement = el;
      const idx = ref ? children.indexOf(ref) : -1;
      if (idx >= 0) children.splice(idx, 0, node);
      else children.push(node);
      return node;
    },
    replaceChildren(...nodes) {
      children.length = 0;
      nodes.forEach(n => this.appendChild(n));
    },
    remove() {
      if (el.parentElement) {
        const idx = el.parentElement.children.indexOf(el);
        if (idx >= 0) el.parentElement.children.splice(idx, 1);
      }
    },
    contains(other) {
      return other === el || children.some(c => c === other || c.contains?.(other));
    },
    closest() { return null; },
    querySelector(sel) {
      if (!el._slots) el._slots = new Map();
      if (sel === '.resource-switch-grid' || sel === '.resource-switch-progress'
        || sel === '.resource-switch-row-main' || sel === '.resource-switch-row-meta'
        || sel === '[data-speed-badge]' || sel === '[data-episode-count]'
        || sel === '[data-quick-status]') {
        if (!el._slots.has(sel)) {
          const slot = makeMiniEl('div');
          slot.parentElement = el;
          el._slots.set(sel, slot);
        }
        return el._slots.get(sel);
      }
      if (sel === '.resource-version-tag') {
        return children.find(c => c.className?.includes('resource-version-tag')) || null;
      }
      return null;
    },
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, once: Boolean(opts?.once) });
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type);
      if (!arr) return;
      listeners.set(type, arr.filter(item => item.fn !== fn));
    },
    emit(type, event) {
      const arr = [...(listeners.get(type) || [])];
      for (const entry of arr) {
        if (entry.once) el.removeEventListener(type, entry.fn);
        entry.fn(event);
      }
    }
  };
  return el;
}

// ---------------------------------------------------------------------------
// 1. P1 #2: js/api.js signal forwarding, timeout covering body read, HTTP status codes, special detail
// ---------------------------------------------------------------------------
test('v1.10.3 api.js forwards init.signal, returns real HTTP status codes, and keeps timeout across body read', async () => {
  const [configSrc, apiSrc] = await Promise.all([read('js/config.js'), read('js/api.js')]);

  let upstreamMode = 'ok';
  let capturedSignal = null;
  let clearedCount = 0;
  let scheduledTimers = [];
  let authExpiredCalls = 0;

  const baseFetch = async (_url, init) => {
    capturedSignal = init?.signal || null;
    if (upstreamMode === '401') {
      return { ok: false, status: 401, url: 'https://tv.example/proxy/x', json: async () => ({}), text: async () => '' };
    }
    if (upstreamMode === '403') {
      return { ok: false, status: 403, url: 'https://tv.example/proxy/x', json: async () => ({}), text: async () => '' };
    }
    if (upstreamMode === 'bad-json') {
      return { ok: true, status: 200, json: async () => ({ unexpected: true }) };
    }
    if (upstreamMode === 'hang-body') {
      return {
        ok: true,
        status: 200,
        json: () => new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Body aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        })
      };
    }
    if (upstreamMode === 'hang-forever') {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      });
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        list: [{
          vod_id: '10',
          vod_name: '测试',
          vod_play_from: 'm3u8',
          vod_play_url: '第1集$https://cdn.example/1.m3u8'
        }]
      })
    };
  };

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
    setTimeout(fn, ms) {
      const entry = { fn, ms, cleared: false };
      scheduledTimers.push(entry);
      return entry;
    },
    clearTimeout(entry) {
      if (entry && !entry.cleared) {
        entry.cleared = true;
        clearedCount++;
      }
    },
    fetch: baseFetch
  };
  sandbox.window = sandbox;
  sandbox.handleAuthExpired = () => { authExpiredCalls++; };
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.extendAPISites({
    s1: { name: 'Source1', api: 'https://s1.example/api' },
    sp: { name: 'Special', api: 'https://sp.example/api', detail: 'https://sp.example///' }
  });
  vm.runInContext(apiSrc, sandbox);

  // 1a) Signal forwarding & caller abort rejects with AbortError
  upstreamMode = 'hang-forever';
  const caller = new AbortController();
  const pendingAbort = sandbox.window.fetch('/api/detail?id=10&source=s1', { signal: caller.signal });
  assert.ok(capturedSignal, 'handleApiRequest must receive linked signal');
  caller.abort();
  assert.equal(capturedSignal.aborted, true, 'aborting caller signal must abort upstream fetch');
  await assert.rejects(() => pendingAbort, err => err?.name === 'AbortError');

  // 1b) Timeout stays armed through response.json() body reading:
  //     - clears in finally on normal completion
  //     - returns HTTP 504 if body hangs past timeout
  upstreamMode = 'ok';
  scheduledTimers = [];
  let normalTimerDuringBody = null;
  const origBaseFetch = sandbox.fetch;
  sandbox.fetch = async (url, init) => {
    const res = await origBaseFetch(url, init);
    const origJson = res.json;
    res.json = async () => {
      normalTimerDuringBody = scheduledTimers.find(t => t.ms === 10000)?.cleared ?? null;
      return origJson();
    };
    return res;
  };
  const okRes = await sandbox.window.fetch('/api/detail?id=10&source=s1');
  assert.equal(okRes.status, 200);
  assert.equal(normalTimerDuringBody, false, 'timeout must still be active during response.json()');
  assert.equal(scheduledTimers.find(t => t.ms === 10000)?.cleared, true, 'timeout must be cleared in finally after body read');
  sandbox.fetch = origBaseFetch;

  upstreamMode = 'hang-body';
  scheduledTimers = [];
  const hangPromise = sandbox.window.fetch('/api/detail?id=10&source=s1');
  await new Promise(r => setImmediate(r));
  const bodyTimer = scheduledTimers.find(t => t.ms === 10000);
  assert.ok(bodyTimer, '10s timeout timer must be created');
  assert.equal(bodyTimer.cleared, false, 'timeout must NOT be cleared before response.json() completes');
  bodyTimer.fn();
  const timeoutRes = await hangPromise;
  assert.equal(timeoutRes.status, 504);
  assert.equal(timeoutRes.ok, false);
  const timeoutJson = await timeoutRes.json();
  assert.equal(timeoutJson.code, 504);

  // 1c) Error responses pass through real HTTP status codes (401, 403, 400, 404, 502)
  upstreamMode = '401';
  const res401 = await sandbox.window.fetch('/api/detail?id=10&source=s1');
  assert.equal(res401.status, 401);
  assert.equal((await res401.json()).code, 401);
  assert.equal(authExpiredCalls, 1);

  upstreamMode = '403';
  const res403 = await sandbox.window.fetch('/api/search?wd=test&source=s1');
  assert.equal(res403.status, 403);
  assert.equal((await res403.json()).code, 403);

  const res400 = await sandbox.window.fetch('/api/detail?source=s1');
  assert.equal(res400.status, 400);
  assert.equal((await res400.json()).code, 400);

  upstreamMode = 'bad-json';
  const res502 = await sandbox.window.fetch('/api/detail?id=10&source=s1');
  assert.equal(res502.status, 502);
  assert.equal((await res502.json()).code, 502);

  // Direct handleApiRequest unknown path returns code 404
  const unknownPayload = JSON.parse(await sandbox.handleApiRequest(new URL('https://tv.example/api/nope')));
  assert.equal(unknownPayload.code, 404);

  // Interceptor rejects invalid Response body status codes (1xx, 204, 205, 304) safely to 200
  const origHandler = sandbox.handleApiRequest;
  for (const invalidCode of [101, 204, 205, 304]) {
    sandbox.handleApiRequest = async () => JSON.stringify({ code: invalidCode, list: [] });
    const safeRes = await sandbox.window.fetch('/api/search?wd=test&source=s1');
    assert.equal(safeRes.status, 200, `status ${invalidCode} must fall back to 200 when body is present`);
  }
  sandbox.handleApiRequest = origHandler;
});

test('v1.10.3 fetchSpecialSourceDetail trims trailing slash, deduplicates after truncating (, and fills episodeNames', async () => {
  const [configSrc, apiSrc] = await Promise.all([read('js/config.js'), read('js/api.js')]);
  const requested = [];
  const timers = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    AbortController,
    Response,
    Request: globalThis.Request,
    location: { origin: 'https://tv.example' },
    localStorage: makeStorage(),
    setTimeout(fn, ms) { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout(t) { if (t) t.cleared = true; },
    fetch: async url => {
      requested.push(String(url));
      return {
        ok: true,
        status: 200,
        text: async () => {
          // Verify timeout is still active while reading body text!
          assert.equal(timers[0].cleared, false, 'special detail timer must remain active during response.text()');
          return '<h1>片名</h1><div class="sketch">简介</div>'
            + '$https://cdn.example/a(1)/x.m3u8'
            + '$https://cdn.example/a(2)/x.m3u8'
            + '$https://cdn.example/b.m3u8';
        }
      };
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.extendAPISites({ sp: { name: 'Special', api: 'https://sp.example/api', detail: 'https://sp.example///' } });
  vm.runInContext(apiSrc, sandbox);

  const payload = JSON.parse(await sandbox.handleApiRequest(new URL('https://tv.example/api/detail?id=99&source=sp')));
  assert.equal(payload.code, 200);
  assert.equal(payload.detailUrl, 'https://sp.example/index.php/vod/detail/id/99.html');
  assert.equal(requested[0], '/proxy/' + encodeURIComponent('https://sp.example/index.php/vod/detail/id/99.html'));
  assert.deepEqual(Array.from(payload.episodes), ['https://cdn.example/a', 'https://cdn.example/b.m3u8']);
  assert.deepEqual(Array.from(payload.episodeNames), ['', '']);
  assert.equal(timers[0].cleared, true);
});

// ---------------------------------------------------------------------------
// 2. P1 #3: unified fetchVodDetail prevents deleted custom_N fallback to defaultSource
// ---------------------------------------------------------------------------
test('v1.10.3 fetchVodDetail rejects empty apiParams without calling fetch and handles 401/body-timeout', async () => {
  const [configSrc, apiSrc] = await Promise.all([read('js/config.js'), read('js/api.js')]);
  const calls = [];
  let authExpired = 0;
  let fetchImpl = async url => {
    calls.push(String(url));
    return {
      ok: true,
      status: 200,
      url: 'https://tv.example' + String(url),
      json: async () => ({ code: 200, episodes: ['https://cdn.example/ep1.m3u8'] })
    };
  };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    AbortController,
    DOMException,
    Response,
    Request: globalThis.Request,
    location: { origin: 'https://tv.example' },
    localStorage: makeStorage({ customAPIs: '[]' }),
    setTimeout,
    clearTimeout,
    fetch: (url, opts) => fetchImpl(url, opts)
  };
  sandbox.window = sandbox;
  sandbox.handleAuthExpired = () => { authExpired++; };
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.extendAPISites({ defaultSrc: { name: 'Default', api: 'https://def.example/api' } });
  vm.runInContext(apiSrc, sandbox);

  // Deleted custom_5 must fail immediately without calling fetch!
  await assert.rejects(
    () => sandbox.window.fetchVodDetail('custom_5', '123'),
    err => err?.status === 400 && /API配置无效/.test(err.message)
  );
  assert.equal(calls.length, 0, 'deleted custom source must never hit /api/detail fallback');

  // Empty source must fail immediately too
  await assert.rejects(
    () => sandbox.window.fetchVodDetail('', '123'),
    err => err?.status === 400
  );
  assert.equal(calls.length, 0);

  // HTTP 401 from /api/detail interceptor calls handleAuthExpired and throws status 401
  fetchImpl = async () => ({
    ok: false,
    status: 401,
    url: 'https://tv.example/proxy/x',
    json: async () => ({ code: 401, msg: 'unauthorized' })
  });
  await assert.rejects(
    () => sandbox.window.fetchVodDetail('defaultSrc', '12'),
    err => err?.status === 401
  );
  assert.ok(authExpired >= 1);

  // Legacy HTTP 200 with JSON { code: 401 } also triggers handleAuthExpired and rejects
  const beforeLegacy = authExpired;
  sandbox.fetch = async () => ({
    ok: true,
    status: 200,
    url: 'https://tv.example/api/detail?id=12&source=defaultSrc',
    json: async () => ({ code: 401, msg: 'expired' })
  });
  await assert.rejects(
    () => sandbox.window.fetchVodDetail('defaultSrc', '12'),
    err => err?.status === 401
  );
  assert.equal(authExpired, beforeLegacy + 1);

  // Verify player.js, quick-play.js, and player-recommendations.js wire into fetchVodDetail
  const [playerSrc, quickSrc, recSrc] = await Promise.all([
    read('js/player.js'),
    read('js/quick-play.js'),
    read('js/player-recommendations.js')
  ]);
  assert.match(playerSrc, /window\.fetchVodDetail\(sourceCode, videoId, \{ cacheBust: true/);
  assert.match(playerSrc, /window\.fetchVodDetail\(sourceCode, videoId, \{ timeoutMs: 6500/);
  assert.match(playerSrc, /window\.fetchVodDetail\(sourceKey, vodId, \{ signal, timeoutMs: 8000/);
  assert.match(playerSrc, /window\.fetchVodDetail\(sourceKey, vodId, \{ cacheBust: true, timeoutMs: 8000/);
  assert.match(quickSrc, /window\.fetchVodDetail\(item\.source_code, item\.vod_id/);
  assert.match(recSrc, /window\.fetchVodDetail\(source, id/);
});

// ---------------------------------------------------------------------------
// 3. P1 #4: video:ended resets history playbackPosition; saveCurrentProgress skips tail 2s
// ---------------------------------------------------------------------------
test('v1.10.3 saveCurrentProgress skips tail 2s and resetCurrentHistoryProgress clears completed episode', async () => {
  const playerSrc = await read('js/player.js');
  const saveFn = extractFunction(playerSrc, 'saveCurrentProgress');
  const resetFn = extractFunction(playerSrc, 'resetCurrentHistoryProgress');
  const saveHistoryFn = extractFunction(playerSrc, 'saveToHistory');

  const storage = makeStorage({
    viewingHistory: JSON.stringify([
      { title: '剧A', sourceName: 's1', vod_id: '10', episodeIndex: 0, playbackPosition: 120, duration: 600, timestamp: 1 },
      { title: '剧A', sourceName: 's2', vod_id: '10', episodeIndex: 0, playbackPosition: 300, duration: 600, timestamp: 1 }
    ])
  });
  const sandbox = {
    VIDEO_PROGRESS_PREFIX: 'videoProgress_',
    URLSearchParams,
    Date,
    Math,
    JSON,
    Number,
    location: { search: '?source=s1&id=10' },
    window: { location: { search: '?source=s1&id=10' }, QuickPlay: { historyInfo: () => ({}) } },
    localStorage: storage,
    currentVideoTitle: '剧A',
    currentVideoUrl: 'https://cdn.example/a.m3u8',
    currentEpisodes: ['https://cdn.example/a.m3u8'],
    currentEpisodeNames: ['第1集'],
    currentEpisodeIndex: 0,
    videoHasEnded: false,
    getVideoId: () => 'vid_a',
    pruneVideoProgressStorage() {},
    art: { video: { currentTime: 598.5, duration: 600 } }
  };
  vm.createContext(sandbox);
  vm.runInContext(`${saveFn}\n${resetFn}\n${saveHistoryFn}`, sandbox);

  // Within tail 2 seconds -> must NOT write progress or overwrite viewingHistory
  sandbox.saveCurrentProgress();
  assert.equal(storage.getItem('videoProgress_vid_a'), null);
  assert.equal(JSON.parse(storage.getItem('viewingHistory'))[0].playbackPosition, 120);

  // video:ended resets matching history entry only
  sandbox.resetCurrentHistoryProgress();
  const afterReset = JSON.parse(storage.getItem('viewingHistory'));
  assert.equal(afterReset[0].playbackPosition, 0);
  assert.equal(afterReset[0].completed, true);
  assert.equal(afterReset[1].playbackPosition, 300, 'other source record must be untouched');

  // Re-watching from 50s clears completed flag and saves position
  sandbox.art.video.currentTime = 50;
  sandbox.saveCurrentProgress();
  const afterResume = JSON.parse(storage.getItem('viewingHistory'));
  assert.equal(afterResume[0].playbackPosition, 50);
  assert.equal(afterResume[0].completed, false);

  // saveToHistory at tail 2s writes playbackPosition=0, completed=true
  sandbox.art.video.currentTime = 599;
  sandbox.saveToHistory();
  const afterHistory = JSON.parse(storage.getItem('viewingHistory'));
  assert.equal(afterHistory[0].playbackPosition, 0);
  assert.equal(afterHistory[0].completed, true);

  // video:ended listener wires resetCurrentHistoryProgress()
  assert.match(playerSrc, /art\.on\('video:ended'[\s\S]*?clearVideoProgress\(\);\s*resetCurrentHistoryProgress\(\);/);

  // Replaying on the same page (video:ended -> play -> saveCurrentProgress) resets videoHasEnded and clears completed
  assert.match(playerSrc, /art\.video\.addEventListener\('play',\s*\(\)\s*=>\s*\{[\s\S]*?videoHasEnded\s*=\s*false;/);
  const playListenerMatch = playerSrc.match(/art\.video\.addEventListener\('play',\s*(\(\)\s*=>\s*\{[\s\S]*?\})\);/);
  assert.ok(playListenerMatch, 'play listener must exist');
  sandbox.videoHasEnded = true;
  sandbox.ignoreNextPauseEvent = true;
  sandbox.userPaused = true;
  sandbox.initialAutoplayAttempted = false;
  sandbox.art.video.currentTime = 30;
  const replayHandler = vm.runInContext(`(${playListenerMatch[1]})`, sandbox);
  replayHandler();
  assert.equal(sandbox.videoHasEnded, false);
  sandbox.saveCurrentProgress();
  const afterReplay = JSON.parse(storage.getItem('viewingHistory'));
  assert.equal(afterReplay[0].playbackPosition, 30);
  assert.equal(afterReplay[0].completed, false);

  // QuickPlay.findHistory skips completed / tail-2s records without resurrecting older record
  const qpSandbox = { window: {}, URL, URLSearchParams, console, setTimeout, clearTimeout };
  vm.createContext(qpSandbox);
  vm.runInContext(await read('js/config.js'), qpSandbox);
  vm.runInContext(await read('js/quick-play.js'), qpSandbox);
  const { findHistory } = qpSandbox.window.QuickPlay.logic;
  assert.equal(findHistory([
    { title: '电影', sourceName: 's1', vod_id: '1', timestamp: 100, playbackPosition: 0, duration: 500, completed: true },
    { title: '电影', sourceName: 's2', vod_id: '2', movieYear: '2025', movieKind: 'movie', timestamp: 50, playbackPosition: 200, duration: 500 }
  ], { title: '电影', source: 's1', id: '1', year: '2025', kind: 'movie' }), null);
  assert.equal(findHistory([
    { title: '电影', sourceName: 's1', vod_id: '1', timestamp: 100, playbackPosition: 499, duration: 500 }
  ], { title: '电影', source: 's1', id: '1' }), null);
});

// ---------------------------------------------------------------------------
// 4. P1 #5: showSwitchResourceModal, testVideoSourceSpeed, switchToResource
// ---------------------------------------------------------------------------
test('v1.10.3 showSwitchResourceModal rereads storage, uses per-source AbortController + maxPages:1, backfills version tag, keeps kind:""', async () => {
  const [configSrc, expSrc, qpSrc, playerSrc] = await Promise.all([
    read('js/config.js'),
    read('js/experience.js'),
    read('js/quick-play.js'),
    read('js/player.js')
  ]);
  const storage = makeStorage({
    selectedAPIs: JSON.stringify(['s1', 's2', 'custom_0']),
    customAPIs: JSON.stringify([{ name: '新自定义', url: 'https://c0.example/api' }])
  });

  const modal = makeMiniEl('div');
  const modalTitle = makeMiniEl('div');
  const modalContent = makeMiniEl('div');
  const searchCalls = [];
  const probedUrls = [];
  const detailCalls = [];
  const destHistory = [];
  let locHref = 'https://tv.example/player.html?source=s1&id=1&title=%E6%96%97%E7%BD%97&year=2024&kind=tv&index=1&episodeName=%E7%AC%AC2%E9%9B%86';

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    AbortController,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Number,
    String,
    Boolean,
    Promise,
    parseInt,
    setTimeout,
    clearTimeout,
    localStorage: storage,
    DEFAULT_SELECTED_APIS: ['s1'],
    currentVideoTitle: '斗罗',
    currentEpisodeIndex: 1,
    currentEpisodeNames: ['第1集', '第2集'],
    currentEpisodes: ['https://cdn.example/s1-ep1.m3u8', 'https://cdn.example/s1-ep2.m3u8'],
    moveModalToFullscreenHost() {},
    closeModal() {},
    showLoading() {},
    hideLoading() {},
    showToast() {},
    getCurrentPlaybackPosition: () => 88,
    saveCurrentProgress() {},
    safeReturnPageUrl: () => '',
    isSameOriginAuthUrl: () => true,
    isDirectPlayableVideoUrl: url => /\.m3u8$/i.test(String(url || '')),
    readStoredList: (key, fb) => {
      try { const v = JSON.parse(storage.getItem(key) || 'null'); return Array.isArray(v) ? v : fb; } catch { return fb; }
    },
    location: {
      origin: 'https://tv.example',
      get href() { return locHref; },
      set href(v) { locHref = String(v); destHistory.push(locHref); },
      get search() { return new URL(locHref).search; }
    },
    document: {
      activeElement: null,
      createElement: makeMiniEl,
      getElementById: id => (id === 'modal' ? modal : id === 'modalTitle' ? modalTitle : id === 'modalContent' ? modalContent : null)
    },
    searchByAPIAndKeyWord: async (apiId, _query, opts) => {
      searchCalls.push({ apiId, maxPages: opts?.maxPages, signal: opts?.signal });
      if (apiId === 's1') {
        opts.onBatch([{ vod_id: '1', vod_name: '斗罗', vod_year: '2024', type_name: '动漫', vod_remarks: 'TC' }]);
        return [];
      }
      if (apiId === 's2') {
        // Remake from 2018 must be rejected; same-year kind:"" (动漫) must be accepted!
        opts.onBatch([
          { vod_id: 'old', vod_name: '斗罗', vod_year: '2018', type_name: '动漫', vod_remarks: '4K' },
          { vod_id: 'noyear', vod_name: '斗罗', vod_year: '', type_name: '动漫', vod_remarks: 'HD' },
          { vod_id: '2', vod_name: '斗罗', vod_year: '2024', type_name: '动漫', vod_remarks: 'HD' }
        ]);
        return [];
      }
      if (apiId === 'custom_0') {
        opts.onBatch([{ vod_id: '3', vod_name: '斗罗', vod_year: '2024', type_name: '国产剧', vod_remarks: '1080P' }]);
        return [];
      }
      return [];
    },
    SourceSpeed: {
      probeEpisodeUrl: async url => {
        probedUrls.push(url);
        return { kbps: 2000, latencyMs: 50, verdict: 'smooth', transport: 'direct' };
      },
      describeResult: () => ({ label: '2.0 MB/s · 流畅', title: '' }),
      scoreResult: r => r.kbps * 1000
    }
  };
  sandbox.window = sandbox;
  sandbox.fetchVodDetail = async (source, id) => {
    detailCalls.push(`${source}:${id}`);
    return {
      episodes: [`https://cdn.example/${source}-ep1.m3u8`, `https://cdn.example/${source}-ep2.m3u8`],
      episodeNames: ['第1集', '第2集'],
      videoInfo: { title: '斗罗' }
    };
  };
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.API_SITES = {
    s1: { name: '源一', api: 'https://s1.example/api' },
    s2: { name: '源二', api: 'https://s2.example/api' }
  };
  vm.runInContext(qpSrc, sandbox);
  vm.runInContext(expSrc, sandbox);

  const helpers = [
    'selectEpisodeUrlForSpeedProbe',
    'testVideoSourceSpeed',
    'formatSpeedDisplay',
    'scoreResourceSpeedForSort',
    'compareResourceSwitchRows',
    'reorderResourceSwitchRows',
    'showSwitchResourceModal',
    'switchToResource'
  ].map(name => extractFunction(playerSrc, name)).join('\n');
  vm.runInContext(`let resourceSwitchProbeController = null;\nlet resourceSwitchDetailCache = new Map();\nwindow.cancelResourceSwitchSpeedChecks = () => { resourceSwitchProbeController?.abort(); resourceSwitchProbeController = null; };\n${helpers}`, sandbox);

  await sandbox.showSwitchResourceModal();
  await new Promise(r => setTimeout(r, 20));

  // Re-read storage included custom_0 and s2
  assert.deepEqual(searchCalls.map(c => c.apiId).sort(), ['custom_0', 's1', 's2']);
  // Every source received maxPages: 1 and its own AbortSignal, aborted immediately on first match
  const signals = new Set(searchCalls.map(c => c.signal));
  assert.equal(signals.size, 3, 'each source must get its own AbortController signal');
  for (const call of searchCalls) {
    assert.equal(call.maxPages, 1);
    assert.equal(call.signal.aborted, true, `source ${call.apiId} must abort immediately upon first match`);
  }

  // Current row backfilled with TC version tag (rank 1 -> is-low)
  const grid = modalContent.querySelector('.resource-switch-grid');
  const currentRow = grid.children.find(r => r.dataset.current === 'true');
  assert.ok(currentRow);
  assert.equal(currentRow.dataset.versionRank, '1');
  const versionTag = currentRow.querySelector('.resource-switch-row-main').querySelector('.resource-version-tag');
  assert.ok(versionTag);
  assert.equal(versionTag.textContent, 'TC');
  assert.match(versionTag.className, /is-low/);

  // Speed probe checked current episode (ep2), NOT ep1
  assert.ok(probedUrls.includes('https://cdn.example/s1-ep2.m3u8'));
  assert.ok(probedUrls.includes('https://cdn.example/s2-ep2.m3u8'));
  assert.ok(!probedUrls.includes('https://cdn.example/s2-ep1.m3u8'));

  // Clicking switch to s2 reuses cached detail without a second fetchVodDetail call!
  const beforeSwitchCalls = detailCalls.filter(c => c === 's2:2').length;
  assert.equal(beforeSwitchCalls, 1);
  await sandbox.switchToResource('s2', '2');
  assert.equal(detailCalls.filter(c => c === 's2:2').length, 1, 'switchToResource must reuse cached detail');
  assert.equal(new URL(destHistory.at(-1)).searchParams.get('position'), '88');
});

test('v1.10.3 switchToResource preserves position when both sides are single-episode with different names', async () => {
  const [configSrc, qpSrc, playerSrc] = await Promise.all([
    read('js/config.js'),
    read('js/quick-play.js'),
    read('js/player.js')
  ]);
  const storage = makeStorage();
  let locHref = 'https://tv.example/player.html?source=s1&id=1&title=Demo&kind=tv&index=0&episodeName=HD';
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Map,
    localStorage: storage,
    currentVideoTitle: 'Demo',
    currentEpisodes: ['https://cdn.example/s1-only.m3u8'],
    closeModal() {},
    showLoading() {},
    hideLoading() {},
    showToast() {},
    getCurrentPlaybackPosition: () => 245,
    saveCurrentProgress() {},
    safeReturnPageUrl: () => '',
    isSameOriginAuthUrl: () => true,
    location: {
      origin: 'https://tv.example',
      get href() { return locHref; },
      set href(v) { locHref = String(v); },
      get search() { return new URL(locHref).search; }
    },
    EpisodeContext: { write() {} }
  };
  sandbox.window = sandbox;
  sandbox.fetchVodDetail = async () => ({
    episodes: ['https://cdn.example/s2-only.m3u8'],
    episodeNames: ['正片'],
    videoInfo: { title: 'Demo' }
  });
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.API_SITES = { s2: { name: '源二', api: 'https://s2.example/api' } };
  vm.runInContext(qpSrc, sandbox);
  vm.runInContext(extractFunction(playerSrc, 'switchToResource'), sandbox);

  await sandbox.switchToResource('s2', '99');
  const dest = new URL(locHref);
  assert.equal(dest.searchParams.get('position'), '245');
  assert.equal(dest.searchParams.get('index'), '0');
});

// ---------------------------------------------------------------------------
// 5. P1 #6: QuickPlay.attach onPause never stops failover and avoids poisoning firstFrameMs
// ---------------------------------------------------------------------------
test('v1.10.3 QuickPlay.attach onPause keeps failover alive and skips poisoned firstFrameMs', async () => {
  const [configSrc, qpSrc] = await Promise.all([read('js/config.js'), read('js/quick-play.js')]);
  const elements = new Map();
  const recorded = [];
  const timers = [];
  const sandbox = {
    window: {},
    URL,
    URLSearchParams,
    console,
    AbortController,
    performance: { now: () => 1000 },
    location: new URL('https://tv.example/player.html?quick=1&title=Test&year=2026&kind=movie&id=1&source=a'),
    history: { replaceState() {} },
    localStorage: makeStorage({ selectedAPIs: '["a","b"]' }),
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, makeMiniEl('div'));
        return elements.get(id);
      },
      createElement: makeMiniEl
    },
    setTimeout(fn, delay) { const t = { fn, delay, cancelled: false }; timers.push(t); return t; },
    clearTimeout(t) { if (t) t.cancelled = true; },
    getApiSearchContext: s => ({ apiBaseUrl: `https://${s}.example/api` }),
    fetch: async url => ({
      ok: true,
      status: 200,
      json: async () => String(url).startsWith('/api/detail')
        ? { episodes: ['https://cdn.example/test.m3u8'], episodeNames: ['正片'] }
        : { list: [{ vod_id: String(url).includes('b.example') ? '2' : '1', vod_name: 'Test', vod_year: '2026', type_name: 'movie' }] }
    })
  };
  sandbox.window.LibreExperience = {
    recordQuality: (source, metrics) => recorded.push({ source, ...metrics }),
    recordStall() {},
    qualityScore: () => 0,
    versionRank: () => 3,
    versionLabel: () => '',
    chooseCandidate: items => items[0]
  };
  sandbox.window.showError = () => {};
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.extendAPISites({ a: { name: 'A' }, b: { name: 'B' } });
  vm.runInContext(qpSrc, sandbox);

  let switchedTo = null;
  sandbox.window.QuickPlay.useSelection = sel => { switchedTo = sel.item.source_code; };
  assert.equal(await sandbox.window.QuickPlay.prepare(), true);

  // Pre-play pause must NOT stop failover (test onError BEFORE emitting playing!)
  const video2 = makeMiniEl('video');
  video2.readyState = 2;
  sandbox.window.QuickPlay.attach(video2);
  video2.emit('pause');
  assert.equal(sandbox.window.QuickPlay.onError(), true, 'onPause must not disable automatic failover');
  await new Promise(r => setImmediate(r));
  await new Promise(r => setTimeout(r, 10));
  assert.equal(switchedTo, 'b');

  // Pre-play pause must taint firstFrameMs so idle wait duration is not recorded
  const beforePausePlay = recorded.length;
  const video = makeMiniEl('video');
  video.readyState = 2;
  sandbox.window.QuickPlay.attach(video);
  video.emit('pause');
  video.emit('playing');
  assert.equal(recorded.length, beforePausePlay, 'firstFrameMs must not be recorded after pre-play pause');

  // Normal playback without pre-play pause records quality normally
  const video3 = makeMiniEl('video');
  video3.readyState = 2;
  sandbox.window.QuickPlay.attach(video3);
  video3.emit('playing');
  assert.equal(recorded.length, beforePausePlay + 1);
  assert.equal(recorded.at(-1).started, true);
});

// ---------------------------------------------------------------------------
// 6. P1 #8 player side: cast follow suppresses local autoplay; openAppCast pauses & marks userPaused
// ---------------------------------------------------------------------------
test('v1.10.3 casting suppresses local autoplay on playEpisode follow and openAppCast callback', async () => {
  const playerSrc = await read('js/player.js');
  const playEpisodeSrc = extractFunction(playerSrc, 'playEpisode');
  const openAppCastSrc = extractFunction(playerSrc, 'openAppCast');

  assert.match(playerSrc, /autoplay:\s*!window\.LibreTVCast\?\.active/);

  const followed = [];
  let pausedCalls = 0;
  let autoplayDuringSwitch = null;
  let removedAutoplayAttrCount = 0;
  const loc = new URL('https://tv.example/player.html?source=s1&id=1&index=0&url=https://cdn.example/1.m3u8');
  const sandbox = {
    URL,
    currentEpisodes: ['https://cdn.example/1.m3u8', 'https://cdn.example/2.m3u8'],
    currentEpisodeNames: ['1', '2'],
    currentEpisodeIndex: 0,
    currentVideoUrl: 'https://cdn.example/1.m3u8',
    videoHasEnded: false,
    playbackRestoreApplied: false,
    preferredRateApplied: false,
    initialAutoplayAttempted: false,
    userPaused: false,
    autoplayMutedNoticeCleanup: null,
    autoplayMutedNoticeShown: false,
    nextEpisodeCard: { reset() {} },
    playbackNotice: { hide() {} },
    progressSaveInterval: null,
    saveHistoryTimer: null,
    isWebkit: false,
    recommendationsLoadTriggered: true,
    art: {
      option: { autoplay: true },
      video: {
        autoplay: true,
        paused: false,
        pause() { pausedCalls++; this.paused = true; },
        removeAttribute(attr) { if (attr === 'autoplay') removedAutoplayAttrCount++; }
      },
      pause() { pausedCalls++; this.video.paused = true; }
    },
    runProgrammaticPause: fn => fn(),
    resetDanmakuState() {},
    resetEpisodePlaybackState() {},
    clearPlaybackTimers() {},
    destroyProgressPreview() {},
    setPlayerLoading() {},
    switchEpisodeSource() {
      autoplayDuringSwitch = {
        videoAutoplay: sandbox.art.video.autoplay,
        optionAutoplay: sandbox.art.option.autoplay
      };
    },
    updateEpisodeInfo() {},
    updateButtonStates() {},
    renderEpisodes() {},
    saveToHistory() {},
    saveCurrentProgress() {},
    appCastSource: () => ({ url: 'https://cdn.example/2.m3u8' }),
    document: { getElementById: () => null },
    history: { replaceState() {} },
    location: loc,
    setTimeout: () => 1,
    clearTimeout() {},
    window: {
      location: loc,
      history: { replaceState() {} },
      LibreTVCast: {
        active: true,
        follow: src => followed.push(src),
        open: (_src, onStarted) => onStarted()
      }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(`${playEpisodeSrc}\n${openAppCastSrc}`, sandbox);

  // While casting, playEpisode must clear video/option autoplay BEFORE switchEpisodeSource
  sandbox.playEpisode(1);
  assert.equal(sandbox.userPaused, true);
  assert.equal(sandbox.initialAutoplayAttempted, true);
  assert.deepEqual(autoplayDuringSwitch, { videoAutoplay: false, optionAutoplay: false });
  assert.ok(removedAutoplayAttrCount >= 1);
  assert.equal(followed.length, 1);
  assert.ok(pausedCalls >= 1);

  // After exiting cast, playEpisode restores normal autoplay on reused video/option
  sandbox.window.LibreTVCast.active = false;
  sandbox.playEpisode(0);
  assert.deepEqual(autoplayDuringSwitch, { videoAutoplay: true, optionAutoplay: true });

  // openAppCast callback must also clear video.autoplay, autoplay attr, and option.autoplay
  sandbox.userPaused = false;
  sandbox.initialAutoplayAttempted = false;
  sandbox.art.video.paused = false;
  sandbox.art.video.autoplay = true;
  sandbox.art.option.autoplay = true;
  const attrBeforeOpen = removedAutoplayAttrCount;
  sandbox.openAppCast();
  assert.equal(sandbox.userPaused, true);
  assert.equal(sandbox.initialAutoplayAttempted, true);
  assert.equal(sandbox.art.video.paused, true);
  assert.equal(sandbox.art.video.autoplay, false);
  assert.equal(sandbox.art.option.autoplay, false);
  assert.equal(removedAutoplayAttrCount, attrBeforeOpen + 1);
});

// ---------------------------------------------------------------------------
// 7. Perf C#3: PlayerRecommendations.load() deferred to first playing or 3s fallback
// ---------------------------------------------------------------------------
test('v1.10.3 scheduleRecommendationsLoad defers load until first playing or 3s fallback', async () => {
  const playerSrc = await read('js/player.js');
  const clearRecFn = extractFunction(playerSrc, 'clearDeferredRecommendationsLoad');
  const scheduleRecFn = extractFunction(playerSrc, 'scheduleRecommendationsLoad');

  let loads = 0;
  let timers = [];
  const video = makeMiniEl('video');
  const sandbox = {
    art: { video },
    window: { PlayerRecommendations: { load: () => { loads++; } } },
    setTimeout(fn, ms) { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout(t) { if (t) t.cleared = true; },
    recommendationsLoadTimer: null,
    recommendationsLoadTriggered: false,
    recommendationsPlayingCleanup: null
  };
  vm.createContext(sandbox);
  vm.runInContext(`${clearRecFn}\n${scheduleRecFn}`, sandbox);

  // Case 1: first playing triggers load and clears 3s fallback
  sandbox.scheduleRecommendationsLoad();
  assert.equal(loads, 0, 'recommendations must not load before playing or 3s fallback');
  assert.equal(timers[0].ms, 3000);
  video.emit('playing');
  assert.equal(loads, 1);
  assert.equal(timers[0].cleared, true);

  // Case 2: 3s fallback fires when playing never happens
  sandbox.recommendationsLoadTriggered = false;
  timers = [];
  sandbox.scheduleRecommendationsLoad();
  assert.equal(loads, 1);
  timers[0].fn();
  assert.equal(loads, 2);
  video.emit('playing');
  assert.equal(loads, 2, 'must not trigger twice');

  assert.doesNotMatch(
    extractFunction(playerSrc, 'initializePageContent'),
    /void window\.PlayerRecommendations\?\.load\(\)/
  );
  assert.match(extractFunction(playerSrc, 'initializePageContent'), /scheduleRecommendationsLoad\(\)/);
});

// ---------------------------------------------------------------------------
// 8. P2 & dead code: 403/404 mid-playback, Escape closes playerStats, useSelection title/rec reload,
//    dead loading HTML removed, recommendations abort previous request + poster signal, QuickPlay auth/empty msg
// ---------------------------------------------------------------------------
test('v1.10.3 recoverMidPlayback fast-fails 403 and limits 404 to 1 retry', async () => {
  const playerSrc = await read('js/player.js');
  const recoverFn = extractFunction(playerSrc, 'recoverMidPlayback');
  const timers = [];
  let interrupted = 0;
  let startLoads = 0;
  const hls = { startLoad() { startLoads++; }, recoverMediaError() {}, swapAudioCodec() {} };
  const recovery = { next() { throw new Error('must not enter 15s backoff for 403/404'); } };
  const sandbox = {
    console: { warn() {} },
    currentHls: hls,
    playbackRecoveryTimer: null,
    showPlaybackInterrupted: () => { interrupted++; },
    setTimeout(fn, ms) { const t = { fn, ms }; timers.push(t); return t; },
    clearTimeout() {}
  };
  vm.createContext(sandbox);
  vm.runInContext(recoverFn, sandbox);

  sandbox.recoverMidPlayback(hls, recovery, { type: 'networkError', details: 'manifestLoadError', response: { code: 403 } });
  assert.equal(interrupted, 1);
  assert.equal(timers.length, 0);

  sandbox.recoverMidPlayback(hls, recovery, { type: 'networkError', details: 'fragLoadError', response: { code: 404 } });
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 1000);
  timers[0].fn();
  assert.equal(startLoads, 1);

  sandbox.recoverMidPlayback(hls, recovery, { type: 'networkError', details: 'fragLoadError', response: { code: 404 } });
  assert.equal(interrupted, 2);
  assert.equal(timers.length, 1, 'second 404 must not schedule another retry');
});

test('v1.10.3 Escape closes playerStats, dead renderResourceInfoBar HTML removed, and useSelection syncs title & recommendations', async () => {
  const playerSrc = await read('js/player.js');
  const keySrc = extractFunction(playerSrc, 'handleKeyboardShortcuts');
  let statsHidden = 0;
  const sandbox = {
    isTypingTarget: () => false,
    art: {},
    shortcutHelp: { isOpen: false, close() {} },
    playerStats: { isOpen: true, hide: () => { statsHidden++; } },
    episodeDrawer: { isOpen: false, close() {} },
    window: { PlayerEnhancements: { shortcutAction: () => ({ type: 'escape' }) } }
  };
  vm.createContext(sandbox);
  vm.runInContext(keySrc, sandbox);
  let prevented = false;
  sandbox.handleKeyboardShortcuts({ key: 'Escape', preventDefault() { prevented = true; } });
  assert.equal(statsHidden, 1);
  assert.equal(prevented, true);

  const infoBarSrc = extractFunction(playerSrc, 'renderResourceInfoBar');
  assert.doesNotMatch(infoBarSrc, /加载中\.\.\./);

  const useSelectionMatch = playerSrc.match(/window\.QuickPlay\.useSelection\s*=\s*\(\{\s*item,\s*detail,\s*index\s*\}\)\s*=>\s*\{[\s\S]*?\n\};/);
  assert.ok(useSelectionMatch);
  assert.match(useSelectionMatch[0], /document\.title\s*=\s*currentVideoTitle/);
  assert.match(useSelectionMatch[0], /getElementById\('videoTitle'\)/);
  assert.match(useSelectionMatch[0], /PlayerRecommendations\?\.load\(true\)/);
});

test('v1.10.3 PlayerRecommendations.load(true) aborts previous request and forwards signal to doubanPoster', async () => {
  const [configSrc, expSrc, filterSrc, recSrc] = await Promise.all([
    read('js/config.js'),
    read('js/experience.js'),
    read('js/douban-filter.js'),
    read('js/player-recommendations.js')
  ]);
  const capturedSignals = [];
  const elements = new Map(['relatedRecommendations', 'franchiseSection', 'franchiseRecommendations', 'playerSynopsis', 'relatedTitle', 'relatedNote'].map(id => [id, makeMiniEl('div')]));
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    AbortController,
    DOMParser: class { parseFromString(s) { return { body: { textContent: s } }; } },
    setTimeout,
    clearTimeout,
    location: new URL('https://tv.example/player.html?title=Test&source=s1&id=1&year=2025&kind=movie'),
    localStorage: makeStorage({ selectedAPIs: '["s1"]' }),
    document: { getElementById: id => elements.get(id) || null, createElement: makeMiniEl }
  };
  sandbox.window = sandbox;
  sandbox.getApiSearchContext = () => ({ apiBaseUrl: 'https://s1.example/api' });
  sandbox.fetchVodDetail = async (_s, _id, opts) => {
    capturedSignals.push({ kind: 'detail', signal: opts.signal });
    return new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  };
  sandbox.fetchVodApiJson = async (_url, _headers, signal) => {
    capturedSignals.push({ kind: 'api', signal });
    return { items: [] };
  };
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  vm.runInContext(expSrc, sandbox);
  vm.runInContext(filterSrc, sandbox);
  vm.runInContext(recSrc, sandbox);

  const first = sandbox.window.PlayerRecommendations.load(true);
  await new Promise(r => setImmediate(r));
  assert.equal(capturedSignals.length, 1);
  assert.equal(capturedSignals[0].signal.aborted, false);

  const second = sandbox.window.PlayerRecommendations.load(true);
  assert.equal(capturedSignals[0].signal.aborted, true, 'load(true) must abort the prior requestGuard');
  await Promise.allSettled([first]);
  // Abort second after verifying cleanly
  const third = sandbox.window.PlayerRecommendations.load(true);
  assert.equal(capturedSignals[1].signal.aborted, true);
  assert.match(recSrc, /doubanPoster\(id, kind, signal\)/);
  assert.match(recSrc, /rexxar\/api\/v2\/\$\{type\}\/\$\{id\}`, API_CONFIG\.search\.headers, signal/);
  await Promise.allSettled([second]);
  sandbox.fetchVodDetail = async () => ({ episodes: [], videoInfo: { title: 'Test' } });
  const fourth = sandbox.window.PlayerRecommendations.load(true);
  await Promise.allSettled([third, fourth]);
});

test('v1.10.3 QuickPlay.open checks isPasswordRequired and empty discovery reports no available source', async () => {
  const [configSrc, qpSrc] = await Promise.all([read('js/config.js'), read('js/quick-play.js')]);
  const elements = new Map();
  let modalShown = 0;
  let assigned = false;
  const sandbox = {
    window: {},
    URL,
    URLSearchParams,
    console,
    AbortController,
    location: new URL('https://tv.example/player.html?quick=1&title=GhostMovie&year=2026&kind=movie'),
    history: { replaceState() {} },
    localStorage: makeStorage({ selectedAPIs: '["s1"]' }),
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, makeMiniEl('div'));
        return elements.get(id);
      },
      createElement: makeMiniEl
    },
    setTimeout,
    clearTimeout,
    getApiSearchContext: () => ({ apiBaseUrl: 'https://s1.example/api' }),
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ list: [] }) })
  };
  sandbox.location.assign = () => { assigned = true; };
  sandbox.window.isPasswordRequired = () => true;
  sandbox.window.showPasswordModal = () => { modalShown++; };
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.extendAPISites({ s1: { name: 'S1' } });
  vm.runInContext(qpSrc, sandbox);

  sandbox.window.QuickPlay.open({ title: 'GhostMovie' });
  assert.equal(modalShown, 1);
  assert.equal(assigned, false);

  const statusNode = makeMiniEl('span');
  const statusPanel = makeMiniEl('div');
  statusPanel._slots = new Map([['[data-quick-status]', statusNode]]);
  elements.set('quickPlayStatus', statusPanel);
  void sandbox.window.QuickPlay.prepare();
  await new Promise(r => setTimeout(r, 30));
  assert.match(statusNode.textContent, /未找到可用片源/);
  assert.doesNotMatch(statusNode.textContent, /请手动选择/);
});
