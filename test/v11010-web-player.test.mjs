import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const read = rel => readFile(path.join(root, rel), 'utf8');

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key)
  };
}

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...names) => names.forEach(n => set.add(n)),
    remove: (...names) => names.forEach(n => set.delete(n)),
    contains: name => set.has(name),
    toggle: (name, force) => {
      const next = force === undefined ? !set.has(name) : Boolean(force);
      if (next) set.add(name);
      else set.delete(name);
      return next;
    }
  };
}

function makeEl(id = '', { classes = [], hidden = false, style = {}, attrs = {} } = {}) {
  const attrMap = new Map(Object.entries(attrs));
  const listeners = new Map();
  const children = [];
  const queryMap = new Map();
  const el = {
    id,
    hidden,
    inert: false,
    disabled: false,
    textContent: '',
    innerHTML: '',
    style: { ...style },
    classList: makeClassList(classes),
    children,
    setAttribute(name, val) { attrMap.set(name, String(val)); },
    getAttribute(name) { return attrMap.has(name) ? attrMap.get(name) : null; },
    removeAttribute(name) { attrMap.delete(name); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    click() {
      const ev = { preventDefault() {}, stopPropagation() {} };
      if (typeof this.onclick === 'function') this.onclick(ev);
      for (const fn of listeners.get('click') || []) fn(ev);
    },
    appendChild(child) {
      children.push(child);
      return child;
    },
    replaceChildren(...nodes) {
      children.length = 0;
      children.push(...nodes);
    },
    querySelector(sel) { return queryMap.get(sel) || children[0] || null; },
    querySelectorAll() { return []; },
    registerChild(sel, child) {
      queryMap.set(sel, child);
      return child;
    },
    focus() {}
  };
  return el;
}

function makeResponse(body, { status = 200, headers = {} } = {}) {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(body);
  let readDone = false;
  let cancelled = false;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        const lower = String(name).toLowerCase();
        for (const [k, v] of Object.entries(headers)) {
          if (k.toLowerCase() === lower) return v;
        }
        return null;
      }
    },
    body: {
      getReader() {
        return {
          async read() {
            if (readDone) return { done: true, value: undefined };
            readDone = true;
            return { done: false, value: bytes };
          },
          async cancel() { cancelled = true; }
        };
      },
      async cancel() { cancelled = true; }
    },
    get _cancelled() { return cancelled; },
    async text() { return body; },
    async json() { return JSON.parse(body); }
  };
}

// ---------------------------------------------------------------------------
// P1-05: password.js clearSensitiveViews + #passwordModal z-index: 10010
// ---------------------------------------------------------------------------
test('v1.10.10 P1-05: handleAuthExpired and logoutPassword share clearSensitiveViews and #passwordModal is z-index 10010', async () => {
  const [passwordSrc, stylesCss, playerCss, indexHtml, playerHtml, diagHtml, tailwindCss] = await Promise.all([
    read('js/password.js'),
    read('css/styles.css'),
    read('css/player.css'),
    read('index.html'),
    read('player.html'),
    read('diagnostics.html'),
    read('css/tailwind.css')
  ]);

  assert.match(stylesCss, /#passwordModal\s*\{[^}]*z-index:\s*10010\s*;/);
  assert.match(playerCss, /#passwordModal\s*\{[^}]*z-index:\s*10010\s*;/);
  assert.match(indexHtml, /id="passwordModal"[^>]*z-\[10010\]/);
  assert.match(playerHtml, /id="passwordModal"[^>]*z-\[10010\]/);
  assert.match(diagHtml, /id="passwordModal"[^>]*z-\[10010\]/);
  assert.match(tailwindCss, /z-\\\[10010\\\]/);

  function createEnv() {
    const els = {
      settingsPanel: makeEl('settingsPanel', { classes: ['show'], attrs: { 'aria-hidden': 'false' } }),
      historyPanel: makeEl('historyPanel', { classes: ['show'], attrs: { 'aria-hidden': 'false' } }),
      modal: makeEl('modal'),
      modalContent: makeEl('modalContent'),
      error: makeEl('error', { style: { display: 'flex' } }),
      'player-loading': makeEl('player-loading', { style: { display: 'flex' } }),
      androidAppUpdateBanner: makeEl('androidAppUpdateBanner', { hidden: false }),
      results: makeEl('results'),
      resultsArea: makeEl('resultsArea'),
      searchFilterBar: makeEl('searchFilterBar', { hidden: false }),
      historyList: makeEl('historyList'),
      continueWatching: makeEl('continueWatching'),
      continueWatchingList: makeEl('continueWatchingList'),
      watchLater: makeEl('watchLater'),
      watchLaterList: makeEl('watchLaterList'),
      recentSearches: makeEl('recentSearches'),
      doubanArea: makeEl('doubanArea'),
      'douban-results': makeEl('douban-results'),
      passwordModal: makeEl('passwordModal', { classes: ['hidden'], style: { display: 'none' } }),
      passwordInput: makeEl('passwordInput'),
      passwordError: makeEl('passwordError', { classes: ['hidden'] }),
      passwordCancelBtn: makeEl('passwordCancelBtn', { classes: ['hidden'] })
    };
    els.passwordModal.registerChild('h2', makeEl());
    els.passwordModal.registerChild('p', makeEl());
    els.passwordModal.registerChild('form', makeEl());
    const castPanel = makeEl('castPanel', { classes: ['cast-panel-backdrop'], hidden: false });
    els.results.innerHTML = '<div>secret</div>';
    els.modalContent.innerHTML = '<div>detail</div>';
    els.historyList.innerHTML = '<li>hist</li>';
    els['douban-results'].innerHTML = '<div>adult</div>';
    els.recentSearches.innerHTML = '<span>query</span>';
    els.continueWatchingList.innerHTML = '<div>cw</div>';
    els.watchLaterList.innerHTML = '<div>wl</div>';
    els.searchFilterBar.innerHTML = '<button>f</button>';

    const calls = {
      cancelSearch: 0,
      cancelHistory: 0,
      cancelMovieSpeed: 0,
      cancelSwitchSpeed: 0,
      closeModal: 0
    };
    const sandbox = {
      console: { log() {}, warn() {}, error() {} },
      Date, Math, JSON, Uint8Array, TextEncoder,
      crypto: globalThis.crypto,
      CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
      localStorage: makeStorage({ passwordVerified: JSON.stringify({ verified: true, timestamp: Date.now() }) }),
      setTimeout: () => 1,
      clearTimeout() {},
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      document: {
        addEventListener() {},
        getElementById: id => els[id] || null,
        querySelectorAll: sel => {
          if (sel === '.cast-panel-backdrop') return [castPanel];
          if (sel === '#player-loading') return [els['player-loading']];
          return [];
        },
        dispatchEvent() {}
      },
      __ENV__: { PASSWORD_PROTECTED: true },
      cancelActiveSearch: () => { calls.cancelSearch++; },
      cancelPlayFromHistory: () => { calls.cancelHistory++; },
      cancelMovieSourceSpeedChecks: () => { calls.cancelMovieSpeed++; },
      cancelResourceSwitchSpeedChecks: () => { calls.cancelSwitchSpeed++; },
      closeModal: () => { calls.closeModal++; }
    };
    sandbox.window = sandbox;
    vm.runInNewContext(passwordSrc, sandbox);
    return { sandbox, els, castPanel, calls };
  }

  // handleAuthExpired keeps passwordModal visible while clearing all sensitive views
  const expired = createEnv();
  expired.sandbox.handleAuthExpired();
  assert.deepEqual(expired.calls, {
    cancelSearch: 1,
    cancelHistory: 1,
    cancelMovieSpeed: 1,
    cancelSwitchSpeed: 1,
    closeModal: 1
  });
  assert.equal(expired.els.settingsPanel.classList.contains('show'), false);
  assert.equal(expired.els.settingsPanel.inert, true);
  assert.equal(expired.els.historyPanel.classList.contains('show'), false);
  assert.equal(expired.els.historyPanel.inert, true);
  assert.equal(expired.els.modal.classList.contains('hidden'), true);
  assert.equal(expired.els.modalContent.innerHTML, '');
  assert.equal(expired.castPanel.hidden, true);
  assert.equal(expired.els.error.style.display, 'none');
  assert.equal(expired.els['player-loading'].style.display, 'none');
  assert.equal(expired.els.androidAppUpdateBanner.hidden, true);
  assert.equal(expired.els.results.innerHTML, '');
  assert.equal(expired.els.resultsArea.classList.contains('hidden'), true);
  assert.equal(expired.els.searchFilterBar.hidden, true);
  assert.equal(expired.els.historyList.innerHTML, '');
  assert.equal(expired.els.continueWatching.classList.contains('hidden'), true);
  assert.equal(expired.els.watchLater.classList.contains('hidden'), true);
  assert.equal(expired.els['douban-results'].innerHTML, '');
  assert.equal(expired.els.passwordModal.classList.contains('hidden'), false);
  assert.equal(expired.els.passwordModal.style.display, 'flex');

  // logoutPassword({ showModal: false }) clears views and hides passwordModal
  const logout = createEnv();
  logout.els.passwordModal.classList.remove('hidden');
  logout.els.passwordModal.style.display = 'flex';
  await logout.sandbox.logoutPassword({ showModal: false });
  assert.equal(logout.calls.cancelSearch, 1);
  assert.equal(logout.calls.cancelMovieSpeed, 1);
  assert.equal(logout.calls.cancelSwitchSpeed, 1);
  assert.equal(logout.castPanel.hidden, true);
  assert.equal(logout.els.error.style.display, 'none');
  assert.equal(logout.els['player-loading'].style.display, 'none');
  assert.equal(logout.els.androidAppUpdateBanner.hidden, true);
  assert.equal(logout.els.passwordModal.classList.contains('hidden'), true);
  assert.equal(logout.els.passwordModal.style.display, 'none');
});

// ---------------------------------------------------------------------------
// P1-06: douban.js clears stale adult results when #doubanArea is hidden
// ---------------------------------------------------------------------------
test('v1.10.10 P1-06: refreshDoubanAdultTagState clears stale adult cards and hidden count when hidden', async () => {
  const doubanSrc = await read('js/douban.js');
  let allowAdult = true;
  const doubanArea = makeEl('doubanArea', { classes: ['hidden'] });
  const doubanResults = makeEl('douban-results');
  const doubanTags = makeEl('douban-tags');
  const hiddenCountEl = makeEl('hiddenCount');
  const hiddenNote = makeEl('douban-hidden-note', { hidden: false });
  hiddenNote.registerChild('[data-hidden-count]', hiddenCountEl);
  doubanResults.innerHTML = '<div data-douban-card="true">old adult card</div>';
  doubanResults.children.push({ dataset: { doubanCard: 'true' } });

  let fetchCalls = 0;
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    localStorage: makeStorage({ doubanEnabled: 'true' }),
    URL,
    setTimeout,
    clearTimeout,
    AbortController,
    document: {
      addEventListener() {},
      getElementById(id) {
        if (id === 'doubanArea') return doubanArea;
        if (id === 'douban-results') return doubanResults;
        if (id === 'douban-tags') return doubanTags;
        if (id === 'douban-hidden-note') return hiddenNote;
        return null;
      },
      createElement: tag => makeEl(tag),
      createDocumentFragment: () => ({ children: [], appendChild(c) { this.children.push(c); return c; } })
    },
    window: {
      shouldShowAdultRecommendTag: () => allowAdult,
      addEventListener() {},
      scrollTo() {}
    },
    fetch: async () => { fetchCalls++; return makeResponse('{"subjects":[]}'); },
    showToast() {}
  };
  sandbox.window.document = sandbox.document;
  vm.createContext(sandbox);
  vm.runInContext(doubanSrc, sandbox);
  // Set current tag to 成人视频 and non-zero hidden count
  vm.runInContext("doubanCurrentTag = '成人视频'; doubanHiddenCount = 3;", sandbox);

  // User re-enables yellow filter while on search page (#doubanArea hidden)
  allowAdult = false;
  sandbox.refreshDoubanAdultTagState();

  assert.equal(vm.runInContext('doubanCurrentTag', sandbox), '热门');
  assert.equal(doubanResults.innerHTML, '');
  assert.equal(vm.runInContext('doubanHiddenCount', sandbox), 0);
  assert.equal(hiddenNote.hidden, true);
  assert.equal(hiddenCountEl.textContent, '0');
  assert.equal(fetchCalls, 0, 'must not reload while #doubanArea is hidden');
});

// ---------------------------------------------------------------------------
// P1-07, P1-08, P2-10: source-health.js auth guards, whenAuthReady, adult probes
// ---------------------------------------------------------------------------
test('v1.10.10 P1-07: runSourceHealthCheck blocks unauthenticated entry and aborts mid-run on 401 without overwriting report', async () => {
  const [configSrc, healthSrc] = await Promise.all([read('js/config.js'), read('js/source-health.js')]);
  const existingReport = {
    checkedAt: '2027-01-01T00:00:00.000Z',
    sources: [{ id: 's1', status: 'ok', successRate: 100 }],
    summary: { total: 1, ok: 1, degraded: 0, failed: 0, successRate: 100 }
  };
  const storage = makeStorage({ sourceHealthReport: JSON.stringify(existingReport) });
  let authed = false;
  let modals = 0;
  const probed = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    AbortController,
    performance: { now: () => 10 },
    setTimeout,
    clearTimeout,
    navigator: { onLine: true },
    location: { origin: 'https://tv.example' },
    localStorage: storage,
    document: { readyState: 'loading', addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    isPasswordProtected: () => true,
    isPasswordVerified: () => authed,
    showPasswordModal: () => { modals++; },
    handleAuthExpired: () => { authed = false; },
    searchByAPIAndKeyWord: async id => {
      probed.push(id);
      if (id === 's2') {
        authed = false;
        return [];
      }
      return [{ vod_id: `${id}-1`, vod_name: id }];
    },
    handleApiRequest: async () => JSON.stringify({ code: 200, episodes: ['https://cdn.example/a.m3u8'] }),
    fetch: async () => makeResponse('#EXTM3U\n#EXTINF:6,\nseg.ts\n', { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } })
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.API_SITES = {};
  sandbox.window.SOURCE_HEALTH_CONCURRENCY = 1;
  vm.runInContext(healthSrc, sandbox);

  // Entry blocked when unauthenticated
  const blocked = await sandbox.window.runSourceHealthCheck(['s1', 's2']);
  assert.equal(blocked, null);
  assert.equal(modals, 1);
  assert.equal(probed.length, 0);
  assert.deepEqual(JSON.parse(storage.getItem('sourceHealthReport')), existingReport);

  // Mid-flight 401 aborts remaining queue and preserves previous report
  authed = true;
  const ids = Array.from({ length: 15 }, (_, i) => `s${i + 1}`);
  const mid = await sandbox.window.runSourceHealthCheck(ids);
  assert.equal(mid, null);
  assert.equal(modals, 2);
  assert.ok(probed.length < ids.length, 'must abort remaining sources after 401');
  assert.deepEqual(JSON.parse(storage.getItem('sourceHealthReport')), existingReport);
});

test('v1.10.10 P1-08: scheduleAutomatic waits for whenAuthReady and schedules only once', async () => {
  const [configSrc, healthSrc] = await Promise.all([read('js/config.js'), read('js/source-health.js')]);
  let authReadyCallback = null;
  let authed = false;
  const scheduled = [];
  const queried = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    AbortController,
    TextDecoder,
    TextEncoder,
    performance: { now: () => 0 },
    localStorage: makeStorage(),
    navigator: { onLine: true, connection: { saveData: true } },
    location: { origin: 'https://tv.example' },
    document: {
      readyState: 'complete',
      addEventListener() {},
      getElementById: id => (id === 'apiCheckboxes' ? makeEl('apiCheckboxes') : null),
      querySelectorAll: () => []
    },
    setTimeout: (fn, ms) => {
      if (ms === 8000) {
        scheduled.push(fn);
        return scheduled.length;
      }
      return setTimeout(fn, ms);
    },
    clearTimeout,
    isPasswordProtected: () => true,
    isPasswordVerified: () => authed,
    whenAuthReady: cb => { authReadyCallback = cb; },
    getApiSearchContext: id => ({ apiBaseUrl: `https://${id}.example/api` }),
    fetchVodApiJson: async url => {
      queried.push(url);
      return { list: [{ vod_id: '1', vod_play_url: '正片$https://cdn.example/1.m3u8' }] };
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.API_SITES = { s1: { name: 'S1', api: 'https://s1.example/api' } };
  sandbox.window.DEFAULT_SELECTED_APIS = ['s1'];
  vm.runInContext(healthSrc, sandbox);

  assert.equal(typeof authReadyCallback, 'function');
  assert.equal(scheduled.length, 0, 'must wait for whenAuthReady before scheduling 8s timer');

  // Login completes later -> invokes callback twice should still schedule once
  authed = true;
  authReadyCallback();
  authReadyCallback();
  assert.equal(scheduled.length, 1);

  // If offline or unauthenticated at fire time, skips run
  authed = false;
  scheduled[0]();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(queried.length, 0);

  // When authenticated and online, runs benchmark
  authed = true;
  scheduled[0]();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(queried.length > 0);
});

test('v1.10.10 P2-10: benchmarkTargetIds follows hadAdult, renderBenchmarkNotice respects yellow filter, and adult probes use videolist', async () => {
  const [configSrc, healthSrc] = await Promise.all([read('js/config.js'), read('js/source-health.js')]);
  const storage = makeStorage({
    yellowFilterEnabled: 'false',
    selectedAPIs: JSON.stringify(['norm1']),
    sourceBenchmarkV1: JSON.stringify({
      at: Date.now(),
      light: true,
      results: {
        norm1: { ok: true, kbps: 1000, searchMs: 100 },
        adult1: { ok: true, kbps: 2000, searchMs: 90 }
      }
    })
  });
  const noticeBox = makeEl('sourceBenchmarkResult');
  const queriedUrls = [];
  let searchCalled = 0;
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    AbortController,
    TextDecoder,
    TextEncoder,
    performance: { now: () => 0 },
    localStorage: storage,
    navigator: { onLine: true, connection: { saveData: true } },
    location: { origin: 'https://tv.example' },
    document: {
      readyState: 'complete',
      addEventListener() {},
      getElementById: id => (id === 'sourceBenchmarkResult' ? noticeBox : null),
      querySelectorAll: () => []
    },
    setTimeout,
    clearTimeout,
    getApiSearchContext: id => ({ apiBaseUrl: `https://${id}.example/api` }),
    fetchVodApiJson: async url => {
      queriedUrls.push(url);
      return { list: [{ vod_id: 'a1', vod_name: 'Sample', vod_play_url: '正片$https://cdn.example/a.m3u8' }] };
    },
    searchByAPIAndKeyWord: async () => {
      searchCalled++;
      return [];
    },
    handleApiRequest: async () => JSON.stringify({ code: 200, episodes: ['https://cdn.example/a.m3u8'] }),
    fetch: async () => makeResponse('#EXTM3U\n#EXTINF:6,\nseg.ts\n', { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } })
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.API_SITES = {
    norm1: { name: '普通源1', api: 'https://norm1.example/api' },
    adult1: { name: '成人源1', api: 'https://adult1.example/api', adult: true }
  };
  vm.runInContext(healthSrc, sandbox);

  // Yellow filter OFF, no adult selected -> benchmark skips adult1
  await sandbox.window.SourceBenchmark.optimize({ mode: 'manual' });
  assert.equal(queriedUrls.some(u => u.includes('adult1.example')), false);

  // Yellow filter OFF, adult1 selected -> benchmark includes adult1 via ?ac=videolist&pg=1
  storage.setItem('selectedAPIs', JSON.stringify(['norm1', 'adult1']));
  queriedUrls.length = 0;
  await sandbox.window.SourceBenchmark.optimize({ mode: 'manual' });
  assert.ok(queriedUrls.some(u => u === 'https://adult1.example/api?ac=videolist&pg=1'));

  // Manual probeSourceHealth on adult1 uses ?ac=videolist&pg=1, never 阿凡达 search
  queriedUrls.length = 0;
  searchCalled = 0;
  const adultProbe = await sandbox.window.probeSourceHealth('adult1');
  assert.equal(adultProbe.status, 'ok');
  assert.equal(searchCalled, 0);
  assert.deepEqual(queriedUrls, ['https://adult1.example/api?ac=videolist&pg=1']);

  // Autopilot probe on adult1 also uses ?ac=videolist&pg=1
  queriedUrls.length = 0;
  await sandbox.window.SourceAutopilot.run({ force: true });
  assert.ok(queriedUrls.some(u => u === 'https://adult1.example/api?ac=videolist&pg=1'));
  assert.equal(queriedUrls.some(u => u.includes('adult1.example') && u.includes(encodeURIComponent('阿凡达'))), false);

  // Re-enabling yellow filter hides adult1 from renderBenchmarkNotice
  storage.setItem('yellowFilterEnabled', 'true');
  const savedStore = JSON.parse(storage.getItem('sourceBenchmarkV1'));
  savedStore.undo = { selected: ['norm1'], at: Date.now(), added: ['adult1'], removed: [] };
  storage.setItem('sourceBenchmarkV1', JSON.stringify(savedStore));
  assert.equal(sandbox.window.SourceBenchmark.undo(), true);
  assert.equal(noticeBox.innerHTML.includes('成人源1'), false);
  assert.equal(noticeBox.innerHTML.includes('普通源1'), true);
});

// ---------------------------------------------------------------------------
// P1-09: quick-play.js splits discoverController and detailController
// ---------------------------------------------------------------------------
test('v1.10.10 P1-09: manual() aborts discovery only for candidate clicks and fallback detailFor checks outerSignal.aborted', async () => {
  const [configSrc, apiSrc, qpSrc] = await Promise.all([
    read('js/config.js'),
    read('js/api.js'),
    read('js/quick-play.js')
  ]);

  function makeQuickPlayEnv({ loadApi }) {
    const statusText = makeEl('statusText');
    const statusPanel = makeEl('quickPlayStatus', { hidden: true });
    statusPanel.registerChild('[data-quick-status]', statusText);
    const choices = makeEl('quickPlayChoices', { hidden: true });
    const titleEl = makeEl('videoTitle');
    let location = new URL('https://example.com/player.html?quick=1&title=潜伏');
    let detailCalls = 0;
    const detailSignals = [];

    const sandbox = {
      window: {},
      URL,
      URLSearchParams,
      Response,
      Headers,
      Request,
      console: { log() {}, warn() {}, error() {} },
      AbortController,
      location,
      history: { replaceState(_s, _t, u) { location = new URL(u); sandbox.location = location; } },
      localStorage: makeStorage({ selectedAPIs: JSON.stringify(['a', 'b']) }),
      document: {
        getElementById(id) {
          if (id === 'quickPlayStatus') return statusPanel;
          if (id === 'quickPlayChoices') return choices;
          if (id === 'videoTitle') return titleEl;
          return null;
        },
        createElement: tag => makeEl(tag)
      },
      getApiSearchContext: source => ({ apiBaseUrl: `https://${source}.example/api` }),
      setTimeout,
      clearTimeout,
      fetch: async (url, init = {}) => {
        const str = String(url);
        if (str.startsWith('/api/detail')) {
          detailCalls++;
          detailSignals.push(Boolean(init.signal?.aborted));
          return makeResponse(JSON.stringify({ code: 200, episodes: ['https://cdn.example/v.m3u8'], episodeNames: ['第1集'] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        const decoded = decodeURIComponent(str);
        if (decoded.includes('ids=')) {
          detailCalls++;
          detailSignals.push(Boolean(init.signal?.aborted));
          return makeResponse(JSON.stringify({
            list: [{ vod_id: '1', vod_name: '潜伏', vod_year: '2009', type_name: '国产剧', vod_play_from: 'hls', vod_play_url: '第1集$https://cdn.example/v.m3u8' }]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        const host = str.includes('a.example') ? 'a' : 'b';
        return makeResponse(JSON.stringify({
          list: host === 'a'
            ? [{ vod_id: '1', vod_name: '潜伏', vod_year: '2009', type_name: '国产剧' }]
            : [{ vod_id: '2', vod_name: '潜伏', vod_year: '2026', type_name: '剧情片' }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    };
    sandbox.window = sandbox;
    sandbox.window.ProxyAuth = { addAuthToProxyUrl: async u => u };
    vm.createContext(sandbox);
    vm.runInContext(configSrc, sandbox);
    sandbox.window.extendAPISites({ a: { name: 'A', api: 'https://a.example/api' }, b: { name: 'B', api: 'https://b.example/api' } });
    if (loadApi) vm.runInContext(apiSrc, sandbox);
    vm.runInContext(qpSrc, sandbox);
    return { sandbox, choices, getDetailCalls: () => detailCalls, detailSignals };
  }

  for (const loadApi of [true, false]) {
    const env = makeQuickPlayEnv({ loadApi });
    const prepPromise = env.sandbox.window.QuickPlay.prepare();
    await new Promise(resolve => setTimeout(resolve, 30));
    // Multiple versions -> waits for choice; user clicks manual() then clicks candidate
    env.sandbox.window.QuickPlay.manual();
    assert.ok(env.choices.children.length >= 1, `expected candidate buttons (loadApi=${loadApi})`);
    env.choices.children[0].click();
    const ok = await prepPromise;
    assert.equal(ok, true, `prepare() must resolve true after manual() + click (loadApi=${loadApi})`);
    assert.equal(env.getDetailCalls(), 1, `detail fetch must fire (loadApi=${loadApi})`);
    assert.deepEqual(env.detailSignals, [false]);
  }

  // Fallback detailFor checks outerSignal.aborted before calling fetch
  const fallbackSrc = await read('js/quick-play.js');
  const detailForFnMatch = fallbackSrc.match(/async function detailFor\([\s\S]*?\n    \}/);
  assert.ok(detailForFnMatch, 'expected detailFor function');
  let fetchCalled = 0;
  const fallbackSandbox = {
    window: {},
    AbortController,
    setTimeout,
    clearTimeout,
    getDetailApiParamsForSource: () => '&source=a',
    fetch: async () => { fetchCalled++; throw new Error('should not fetch'); }
  };
  vm.createContext(fallbackSandbox);
  vm.runInContext(`function createAbortError(){ const e = new Error('aborted'); e.name = 'AbortError'; return e; }\n${detailForFnMatch[0]}`, fallbackSandbox);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    fallbackSandbox.detailFor({ source_code: 'a', vod_id: '1' }, aborted.signal),
    err => err?.name === 'AbortError'
  );
  assert.equal(fetchCalled, 0);
});

test('v1.10.10 P1-09: manual() during an in-flight stuck select() keeps prepare() alive for candidate click and stop() exits', async () => {
  const [configSrc, apiSrc, qpSrc] = await Promise.all([
    read('js/config.js'),
    read('js/api.js'),
    read('js/quick-play.js')
  ]);

  function makeInFlightEnv(initialSearch) {
    const statusText = makeEl('statusText');
    const statusPanel = makeEl('quickPlayStatus', { hidden: true });
    statusPanel.registerChild('[data-quick-status]', statusText);
    const choices = makeEl('quickPlayChoices', { hidden: true });
    const titleEl = makeEl('videoTitle');
    let location = new URL(`https://example.com/player.html${initialSearch}`);
    const detailCalls = [];
    const sandbox = {
      window: {},
      URL,
      URLSearchParams,
      Response,
      Headers,
      Request,
      console: { log() {}, warn() {}, error() {} },
      AbortController,
      location,
      history: { replaceState(_s, _t, u) { location = new URL(u); sandbox.location = location; } },
      localStorage: makeStorage({ selectedAPIs: JSON.stringify(['a', 'b']) }),
      document: {
        getElementById(id) {
          if (id === 'quickPlayStatus') return statusPanel;
          if (id === 'quickPlayChoices') return choices;
          if (id === 'videoTitle') return titleEl;
          return null;
        },
        createElement: tag => makeEl(tag)
      },
      getApiSearchContext: source => ({ apiBaseUrl: `https://${source}.example/api` }),
      setTimeout,
      clearTimeout,
      fetch: async (url, init = {}) => {
        const decoded = decodeURIComponent(String(url));
        if (decoded.includes('ids=')) {
          const id = decoded.includes('ids=1') ? '1' : '2';
          detailCalls.push({ id, abortedAtStart: Boolean(init.signal?.aborted) });
          if (id === '1') {
            return await new Promise((_resolve, reject) => {
              init.signal?.addEventListener('abort', () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
              }, { once: true });
            });
          }
          return makeResponse(JSON.stringify({
            list: [{ vod_id: '2', vod_name: '潜伏', vod_year: '2009', type_name: '国产剧', vod_play_from: 'hls', vod_play_url: '第1集$https://cdn.example/b.m3u8' }]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        const isA = decoded.includes('a.example');
        return makeResponse(JSON.stringify({
          list: isA
            ? [{ vod_id: '1', vod_name: '潜伏', vod_year: '2009', type_name: '国产剧' }]
            : [{ vod_id: '2', vod_name: '潜伏', vod_year: '2009', type_name: '国产剧' }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    };
    sandbox.window = sandbox;
    sandbox.window.ProxyAuth = { addAuthToProxyUrl: async u => u };
    vm.createContext(sandbox);
    vm.runInContext(configSrc, sandbox);
    sandbox.window.extendAPISites({ a: { name: 'A', api: 'https://a.example/api' }, b: { name: 'B', api: 'https://b.example/api' } });
    vm.runInContext(apiSrc, sandbox);
    vm.runInContext(qpSrc, sandbox);
    return { sandbox, choices, detailCalls };
  }

  // In-flight stuck select(id=1) -> manual() -> click candidate B (id=2) -> second detail request succeeds & prepare() returns true
  const env = makeInFlightEnv('?quick=1&title=潜伏&year=2009&kind=tv&source=a&id=1');
  const prepPromise = env.sandbox.window.QuickPlay.prepare();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(env.detailCalls, [{ id: '1', abortedAtStart: false }]);

  env.sandbox.window.QuickPlay.manual();
  await new Promise(resolve => setTimeout(resolve, 15));
  const candB = env.choices.children.find(btn => btn.textContent.includes('B'));
  assert.ok(candB, 'expected candidate B button in #quickPlayChoices');
  candB.click();
  const ok = await prepPromise;
  assert.equal(ok, true, 'prepare() must stay alive after manual() interrupts stuck select() and succeed on candidate click');
  assert.deepEqual(env.detailCalls, [
    { id: '1', abortedAtStart: false },
    { id: '2', abortedAtStart: false }
  ]);

  // External stop() during stuck select(id=1) terminates prepare() with false
  const stoppedEnv = makeInFlightEnv('?quick=1&title=潜伏&year=2009&kind=tv&source=a&id=1');
  const stoppedPromise = stoppedEnv.sandbox.window.QuickPlay.prepare();
  await new Promise(resolve => setTimeout(resolve, 20));
  stoppedEnv.sandbox.window.QuickPlay.stop();
  assert.equal(await stoppedPromise, false);
});

// ---------------------------------------------------------------------------
// P2-08: diagnostics.js queues reruns and validates first 512B of proxy probe
// ---------------------------------------------------------------------------
test('v1.10.10 P2-08: renderDiagnostics queues passwordVerified/force and getProxyDiagnostic validates first 512B', async () => {
  const diagSrc = await read('js/diagnostics.js');
  const els = {
    'password-status': makeEl('password-status'),
    'proxy-status': makeEl('proxy-status'),
    'pwa-status': makeEl('pwa-status'),
    'source-status': makeEl('source-status')
  };
  let authed = false;
  let proxyResponses = [];
  let proxyCall = 0;
  let abortSeen = 0;
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    AbortController,
    TextDecoder,
    setTimeout,
    clearTimeout,
    navigator: { serviceWorker: {} },
    location: { search: '' },
    escapeHtmlAttr: s => String(s),
    document: {
      addEventListener() {},
      getElementById: id => els[id] || null
    },
    fetch: async (url, init = {}) => {
      if (String(url).startsWith('/proxy/')) {
        const idx = proxyCall++;
        const spec = proxyResponses[idx] || proxyResponses.at(-1);
        if (spec.waitForAbort) {
          return await new Promise((resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              abortSeen++;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            }, { once: true });
            spec.resolve = () => resolve(makeResponse(spec.body, spec));
          });
        }
        return makeResponse(spec.body, spec);
      }
      return makeResponse('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  };
  sandbox.window = sandbox;
  sandbox.checkSession = async () => ({ configured: true, authenticated: authed });
  sandbox.waitForPasswordReady = async () => {};
  sandbox.API_SITES = { s1: { name: 'S1', api: 'https://s1.example/api' } };
  sandbox.loadSourceHealthReport = () => null;
  vm.createContext(sandbox);
  vm.runInContext(diagSrc, sandbox);

  // Proxy validation cases
  for (const [label, spec, expectedClass] of [
    ['HTML WAF page with 200', { body: '<!doctype html><html><body>challenge</body></html>', headers: { 'Content-Type': 'text/plain' } }, 'diagnostic-warn'],
    ['empty 200 body', { body: '', headers: { 'Content-Type': 'application/json' } }, 'diagnostic-warn'],
    ['plain error text', { body: 'bad gateway', headers: { 'Content-Type': 'text/plain' } }, 'diagnostic-warn'],
    ['JSON object without list', { body: '{"code":403,"msg":"blocked"}', headers: { 'Content-Type': 'application/json' } }, 'diagnostic-warn'],
    ['truncated non-list JSON', { body: `{"data":"${'x'.repeat(600)}"}`, headers: { 'Content-Type': 'application/json' } }, 'diagnostic-warn'],
    ['small valid list JSON', { body: '{"code":1,"list":[]}', headers: { 'Content-Type': 'application/json' } }, 'diagnostic-ok'],
    ['large valid list JSON (>512B)', { body: `{"code":1,"list":[{"vod_id":"1","vod_name":"${'A'.repeat(600)}"}]}`, headers: { 'Content-Type': 'application/json' } }, 'diagnostic-ok']
  ]) {
    authed = true;
    proxyCall = 0;
    proxyResponses = [spec];
    await sandbox.renderDiagnostics({ force: true });
    assert.equal(els['proxy-status'].className, `diagnostic-item ${expectedClass}`, label);
  }

  // Concurrent queue: passwordVerified (WITHOUT force) arrives while first proxy probe is stuck
  authed = true;
  proxyCall = 0;
  abortSeen = 0;
  els['proxy-status'].className = 'diagnostic-item diagnostic-warn';
  els['pwa-status'].className = 'diagnostic-item diagnostic-warn';
  els['source-status'].className = 'diagnostic-item diagnostic-warn';
  const freshSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    AbortController,
    TextDecoder,
    setTimeout,
    clearTimeout,
    navigator: { serviceWorker: {} },
    location: { search: '' },
    escapeHtmlAttr: s => String(s),
    document: {
      addEventListener() {},
      getElementById: id => els[id] || null
    },
    fetch: async (url, init = {}) => {
      if (String(url).startsWith('/proxy/')) {
        const idx = proxyCall++;
        const spec = proxyResponses[idx] || proxyResponses.at(-1);
        if (spec.waitForAbort) {
          return await new Promise((resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              abortSeen++;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            }, { once: true });
            spec.resolve = () => resolve(makeResponse(spec.body, spec));
          });
        }
        return makeResponse(spec.body, spec);
      }
      return makeResponse('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  };
  freshSandbox.window = freshSandbox;
  freshSandbox.checkSession = async () => ({ configured: true, authenticated: authed });
  freshSandbox.waitForPasswordReady = async () => {};
  freshSandbox.API_SITES = { s1: { name: 'S1', api: 'https://s1.example/api' } };
  freshSandbox.loadSourceHealthReport = () => null;
  vm.createContext(freshSandbox);
  vm.runInContext(diagSrc, freshSandbox);

  proxyResponses = [
    { waitForAbort: true, body: '{"code":1,"list":[]}', headers: { 'Content-Type': 'application/json' } },
    { body: '{"code":1,"list":[]}', headers: { 'Content-Type': 'application/json' } }
  ];
  const np1 = freshSandbox.renderDiagnostics({ fromEvent: 'DOMContentLoaded' });
  await new Promise(resolve => setTimeout(resolve, 15));
  const np2 = freshSandbox.renderDiagnostics({ fromEvent: 'passwordVerified' });
  await Promise.all([np1, np2]);
  assert.equal(abortSeen, 1, 'non-force passwordVerified interrupts stale proxy probe');
  assert.equal(proxyCall, 2, 'non-force passwordVerified must NOT skip after interrupted pass 1');
  assert.equal(els['proxy-status'].className, 'diagnostic-item diagnostic-ok');
  assert.equal(els['pwa-status'].className, 'diagnostic-item diagnostic-warn');
  assert.match(els['pwa-status'].innerHTML, /PWA 元数据正常/);
  assert.match(els['source-status'].innerHTML, /尚未生成源健康报告/);

  // Concurrent queue: force refresh also re-runs
  proxyCall = 0;
  abortSeen = 0;
  const firstProbe = { waitForAbort: true, body: '{"code":1,"list":[]}', headers: { 'Content-Type': 'application/json' } };
  proxyResponses = [firstProbe, { body: '{"code":1,"list":[]}', headers: { 'Content-Type': 'application/json' } }];
  const p1 = sandbox.renderDiagnostics({ fromEvent: 'DOMContentLoaded' });
  await new Promise(resolve => setTimeout(resolve, 15));
  const p2 = sandbox.renderDiagnostics({ fromEvent: 'passwordVerified', force: true });
  await Promise.all([p1, p2]);
  assert.equal(abortSeen, 1, 'queued force refresh aborts stale proxy probe');
  assert.equal(proxyCall, 2, 'queued refresh must re-run proxy probe');
  assert.equal(els['proxy-status'].className, 'diagnostic-item diagnostic-ok');
});

// ---------------------------------------------------------------------------
// P1-10 & P2-31 (Web): android-app.js subpath rewrite, relative path, credentials
// ---------------------------------------------------------------------------
test('v1.10.10 P1-10 & P2-31: android-app.js rewrites download card links, supports relative download/*.apk, and sends credentials', async () => {
  const script = await read('js/android-app.js');
  const phoneLink = makeEl('phone', { attrs: { href: '/download/LibreTV.apk' } });
  const tvLink = makeEl('tv', { attrs: { href: '/download/LibreTV-TV.apk' } });
  const hint = makeEl('hint');
  const downloadCard = makeEl('androidAppDownloadCard', { hidden: true });
  downloadCard.registerChild('.android-app-phone', phoneLink);
  downloadCard.registerChild('.android-app-tv', tvLink);
  downloadCard.registerChild('.android-app-hint', hint);

  const browserWindow = {
    location: { href: 'https://tv.example/sub/index.html' },
    sessionStorage: makeStorage()
  };
  const browserSandbox = {
    window: browserWindow,
    URL,
    navigator: { userAgent: 'Mozilla/5.0 Linux Android 14 Mobile', platform: 'Linux', maxTouchPoints: 5 },
    document: {
      readyState: 'complete',
      baseURI: 'https://tv.example/sub/',
      addEventListener() {},
      getElementById: id => (id === 'androidAppDownloadCard' ? downloadCard : null)
    },
    console
  };
  vm.runInNewContext(script, browserSandbox);

  assert.equal(downloadCard.hidden, false);
  assert.equal(phoneLink.getAttribute('href'), '/sub/download/LibreTV.apk');
  assert.equal(tvLink.getAttribute('href'), '/sub/download/LibreTV-TV.apk');

  const { safeApkPath, resolveApkHref } = browserWindow.AndroidAppHint;
  assert.equal(safeApkPath('download/LibreTV.apk'), 'download/LibreTV.apk');
  assert.equal(safeApkPath('download/LibreTV-TV.apk'), 'download/LibreTV-TV.apk');
  assert.equal(resolveApkHref('download/LibreTV.apk'), '/sub/download/LibreTV.apk');
  for (const bad of ['./download/LibreTV.apk', '../download/LibreTV.apk', 'foo/download/LibreTV.apk', 'download/nested/a.apk']) {
    assert.equal(safeApkPath(bad), '', `expected rejected relative path: ${bad}`);
  }

  // Legacy shell checkLegacyManifest explicitly passes credentials: 'same-origin'
  const fetchCalls = [];
  const legacyCard = makeEl('androidAppSettingsCard', { hidden: true });
  legacyCard.registerChild('.android-app-site', makeEl());
  legacyCard.registerChild('.android-app-version', makeEl());
  legacyCard.registerChild('.android-app-update-box', makeEl({ hidden: true }));
  legacyCard.registerChild('.android-app-update-text', makeEl());
  legacyCard.registerChild('.android-app-update-progress', makeEl({ hidden: true }));
  legacyCard.registerChild('.android-app-check-update', makeEl());
  legacyCard.registerChild('.android-app-install-update', makeEl({ hidden: true }));
  legacyCard.registerChild('.android-app-download-update', makeEl({ hidden: true }));
  legacyCard.registerChild('.android-app-cancel-update', makeEl({ hidden: true }));
  legacyCard.registerChild('.android-app-change-site', makeEl());

  const legacyWindow = {
    LibreTVApp: { siteUrl: () => 'https://tv.example/sub/', version: () => '1.2.4', changeSite() {} },
    location: { href: 'https://tv.example/sub/' },
    sessionStorage: makeStorage(),
    confirm: () => true
  };
  const legacySandbox = {
    window: legacyWindow,
    URL,
    navigator: { userAgent: 'Mozilla/5.0 Android LibreTVApp/1.2.4', platform: 'Linux', maxTouchPoints: 5 },
    document: {
      readyState: 'complete',
      baseURI: 'https://tv.example/sub/',
      addEventListener() {},
      getElementById: id => (id === 'androidAppSettingsCard' ? legacyCard : null)
    },
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      return makeResponse(JSON.stringify({
        schema: 1,
        phone: { versionCode: 12, versionName: '1.2.7', size: 120000, path: 'download/LibreTV.apk' }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    console
  };
  vm.runInNewContext(script, legacySandbox);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, '/sub/download/android-update.json');
  assert.equal(fetchCalls[0].init?.credentials, 'same-origin');
  assert.equal(legacyCard.querySelector('.android-app-download-update').getAttribute('href'), '/sub/download/LibreTV.apk');
});
