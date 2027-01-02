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
    removeItem: key => map.delete(key),
    clear: () => map.clear()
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

function makeEl(id = '', { classes = [], hidden = false, style = {}, attrs = {}, dataset = {} } = {}) {
  const attrMap = new Map(Object.entries(attrs));
  const listeners = new Map();
  const children = [];
  const queryMap = new Map();
  const el = {
    id,
    hidden,
    inert: false,
    disabled: false,
    value: '',
    textContent: '',
    innerHTML: '',
    dataset: { ...dataset },
    style: { ...style },
    classList: makeClassList(classes),
    children,
    isConnected: true,
    get childElementCount() { return children.length; },
    setAttribute(name, val) { attrMap.set(name, String(val)); },
    getAttribute(name) { return attrMap.has(name) ? attrMap.get(name) : null; },
    removeAttribute(name) { attrMap.delete(name); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      for (const fn of listeners.get(ev?.type) || []) fn(ev);
    },
    appendChild(child) { children.push(child); return child; },
    append(...nodes) { children.push(...nodes); },
    replaceChildren(...nodes) { children.length = 0; children.push(...nodes); },
    registerChild(sel, child) { queryMap.set(sel, child); return child; },
    querySelector(sel) { return queryMap.get(sel) || null; },
    querySelectorAll(sel) { return queryMap.has(sel) ? [queryMap.get(sel)] : []; },
    insertAdjacentHTML() {},
    click() {
      const ev = { preventDefault() {}, stopPropagation() {} };
      if (typeof this.onclick === 'function') this.onclick(ev);
      for (const fn of listeners.get('click') || []) fn(ev);
    },
    focus() {}
  };
  return el;
}

function makeResponse(body, { status = 200, headers = {} } = {}) {
  const headerMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => headerMap.get(String(name).toLowerCase()) || null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    body: { cancel: async () => {} }
  };
}

function extractFunction(src, name) {
  const marker = src.indexOf(`function ${name}(`);
  assert.ok(marker >= 0, `Could not find function ${name}`);
  const asyncPrefix = src.slice(Math.max(0, marker - 6), marker) === 'async ' ? marker - 6 : marker;
  const parenOpen = src.indexOf('(', marker);
  let pDepth = 0;
  let parenClose = parenOpen;
  for (; parenClose < src.length; parenClose++) {
    if (src[parenClose] === '(') pDepth++;
    else if (src[parenClose] === ')') {
      pDepth--;
      if (pDepth === 0) break;
    }
  }
  let i = src.indexOf('{', parenClose);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(asyncPrefix, i + 1);
    }
  }
  throw new Error(`Unclosed function ${name}`);
}

// ---------------------------------------------------------------------------
// 1. P1 #3: Unauthenticated DOM & in-memory state leaks
// ---------------------------------------------------------------------------
test('v1.10.13 P1 #3: initPasswordProtection clears sensitive views and clearSensitiveViews aborts hooks', async () => {
  const passwordSrc = await read('js/password.js');

  for (const mode of ['unconfigured', 'unauthenticated', 'fallback']) {
    const calls = {
      resetSearchState: 0,
      cancelDouban: 0,
      cancelHealth: 0,
      cancelAutopilot: 0,
      cancelBenchmark: 0,
      clearAvailability: 0,
      showModal: 0
    };
    const results = makeEl('results');
    results.innerHTML = '<div>leak</div>';
    const resultsArea = makeEl('resultsArea');
    const passwordModal = makeEl('passwordModal', { classes: ['hidden'], style: { display: 'none' } });
    passwordModal.registerChild('h2', makeEl());
    passwordModal.registerChild('p', makeEl());
    passwordModal.registerChild('form', makeEl());
    const passwordError = makeEl('passwordError', { classes: ['hidden'] });
    const els = { results, resultsArea, passwordModal, passwordError };

    const sandbox = {
      console: { log() {}, warn() {}, error() {} },
      Date, Math, JSON, Uint8Array, TextEncoder,
      crypto: globalThis.crypto,
      CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
      localStorage: makeStorage(mode === 'unauthenticated' ? { passwordVerified: JSON.stringify({ verified: true, timestamp: Date.now() }) } : {}),
      setTimeout: () => 1,
      clearTimeout() {},
      document: {
        getElementById: id => els[id] || null,
        querySelectorAll: () => [],
        addEventListener() {},
        dispatchEvent() {}
      },
      fetch: async () => {
        if (mode === 'unconfigured') return makeResponse({ configured: false, authenticated: false });
        if (mode === 'unauthenticated') return makeResponse({ configured: true, authenticated: false });
        return makeResponse({ error: true }, { status: 500 });
      }
    };
    sandbox.window = sandbox;
    sandbox.__ENV__ = mode === 'fallback' ? { PASSWORD_PROTECTED: true } : {};
    sandbox.resetSearchState = () => { calls.resetSearchState++; };
    sandbox.cancelDoubanRequests = () => { calls.cancelDouban++; };
    sandbox.SourceHealth = { cancel: () => { calls.cancelHealth++; } };
    sandbox.SourceAutopilot = { cancel: () => { calls.cancelAutopilot++; } };
    sandbox.SourceBenchmark = { cancel: () => { calls.cancelBenchmark++; } };
    sandbox.SourceAvailability = { clearQueue: () => { calls.clearAvailability++; } };

    vm.createContext(sandbox);
    vm.runInContext(passwordSrc, sandbox);
    await sandbox.initPasswordProtection();

    assert.equal(results.innerHTML, '', `${mode}: results must be cleared`);
    assert.equal(resultsArea.classList.contains('hidden'), true, `${mode}: resultsArea must be hidden`);
    assert.equal(calls.resetSearchState, 1, `${mode}: resetSearchState called`);
    assert.equal(calls.cancelDouban, 1, `${mode}: cancelDoubanRequests called`);
    assert.equal(calls.cancelHealth, 1, `${mode}: SourceHealth.cancel called`);
    assert.equal(calls.cancelAutopilot, 1, `${mode}: SourceAutopilot.cancel called`);
    assert.equal(calls.cancelBenchmark, 1, `${mode}: SourceBenchmark.cancel called`);
    assert.equal(calls.clearAvailability, 1, `${mode}: SourceAvailability.clearQueue called`);
    assert.equal(passwordModal.style.display, 'flex', `${mode}: passwordModal stays visible`);
  }
});

test('v1.10.13 P1 #3: renderWatchLater/renderContinueWatching guard isUiAuthBlocked and resetSearchState clears app state', async () => {
  const [uiSrc, appSrc] = await Promise.all([read('js/ui.js'), read('js/app.js')]);
  const blockedSrc = extractFunction(uiSrc, 'isUiAuthBlocked');
  const watchLaterSrc = extractFunction(uiSrc, 'renderWatchLater');
  const continueSrc = extractFunction(uiSrc, 'renderContinueWatching');

  const watchLaterSection = makeEl('watchLater');
  const watchLaterList = makeEl('watchLaterList');
  watchLaterList.appendChild(makeEl('secret1'));
  const continueSection = makeEl('continueWatching');
  const continueList = makeEl('continueWatchingList');
  continueList.appendChild(makeEl('secret2'));
  const storageListeners = [];
  const uiSandbox = {
    document: {
      getElementById: id => ({
        watchLater: watchLaterSection,
        watchLaterList,
        continueWatching: continueSection,
        continueWatchingList: continueList
      }[id] || null),
      addEventListener() {}
    },
    window: {
      isAuthReadyForApp: () => false,
      LibreExperience: {
        watchLater: () => [{ title: 'Private Movie' }],
        unfinishedHistory: () => [{ title: 'Private Show', playbackPosition: 100, duration: 200 }]
      },
      addEventListener: (type, fn) => { if (type === 'storage') storageListeners.push(fn); }
    },
    LibreExperience: {
      watchLater: () => [{ title: 'Private Movie' }],
      unfinishedHistory: () => [{ title: 'Private Show', playbackPosition: 100, duration: 200 }]
    },
    getViewingHistory: () => [{ title: 'Private Show', playbackPosition: 100, duration: 200 }]
  };
  vm.createContext(uiSandbox);
  vm.runInContext(`${blockedSrc}\n${watchLaterSrc}\n${continueSrc}`, uiSandbox);
  uiSandbox.renderWatchLater();
  uiSandbox.renderContinueWatching();

  assert.equal(watchLaterSection.classList.contains('hidden'), true);
  assert.equal(watchLaterList.children.length, 0);
  assert.equal(continueSection.classList.contains('hidden'), true);
  assert.equal(continueList.children.length, 0);

  // resetSearchState clears all search variables and #searchInput.value
  const resetFn = extractFunction(appSrc, 'resetSearchState');
  const searchInput = makeEl('searchInput');
  searchInput.value = 'old query';
  const clearBtn = makeEl('clearSearchInput');
  let cancelCalls = 0;
  const appSandbox = {
    hasActiveSearchSnapshot: true,
    activeSearchCompletedSources: new Set(['s1']),
    currentSearchResults: [{ vod_name: 'Secret' }],
    rawSearchResults: [{ vod_name: 'Secret' }],
    currentSearchGroups: [[{ vod_name: 'Secret' }]],
    currentSearchGroupsByKey: new Map([['k', [{ vod_name: 'Secret' }]]]),
    lastSearchRender: { query: 'old', completed: 1, total: 1 },
    searchFilterBarSignature: 'sig',
    cancelActiveSearch: () => { cancelCalls++; },
    document: { getElementById: id => ({ searchInput, clearSearchInput: clearBtn }[id] || null) },
    window: {}
  };
  vm.createContext(appSandbox);
  vm.runInContext(resetFn, appSandbox);
  appSandbox.resetSearchState();

  assert.equal(cancelCalls, 1);
  assert.equal(appSandbox.hasActiveSearchSnapshot, false);
  assert.equal(appSandbox.activeSearchCompletedSources.size, 0);
  assert.equal(appSandbox.currentSearchResults.length, 0);
  assert.equal(appSandbox.rawSearchResults.length, 0);
  assert.equal(appSandbox.currentSearchGroups.length, 0);
  assert.equal(appSandbox.currentSearchGroupsByKey.size, 0);
  assert.equal(appSandbox.searchFilterBarSignature, '');
  assert.equal(searchInput.value, '');
  assert.equal(clearBtn.classList.contains('hidden'), true);
});

// ---------------------------------------------------------------------------
// 2. P1 #4: Stop 401 storms in source-health, source-availability & diagnostics
// ---------------------------------------------------------------------------
test('v1.10.13 P1 #4: autopilot/benchmark/availability abort on auth expiry and diagnostics calls handleAuthExpired', async () => {
  const [configSrc, healthSrc, availSrc, diagSrc] = await Promise.all([
    read('js/config.js'),
    read('js/source-health.js'),
    read('js/source-availability.js'),
    read('js/diagnostics.js')
  ]);

  let authed = true;
  let fetchCount = 0;
  const storage = makeStorage({
    selectedAPIs: JSON.stringify(['s1', 's2', 's3']),
    sourceHealthHistoryV1: JSON.stringify({})
  });
  const healthSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController, TextDecoder, TextEncoder,
    performance: { now: () => 10 },
    localStorage: storage,
    navigator: { onLine: true, connection: { saveData: true } },
    location: { origin: 'https://tv.example' },
    document: { readyState: 'complete', addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    setTimeout, clearTimeout,
    isAuthReadyForApp: () => authed,
    getApiSearchContext: id => ({ apiBaseUrl: `https://${id}.example/api?token=xyz` }),
    fetchVodApiJson: async () => {
      fetchCount++;
      authed = false;
      return null;
    }
  };
  healthSandbox.window = healthSandbox;
  vm.createContext(healthSandbox);
  vm.runInContext(configSrc, healthSandbox);
  healthSandbox.window.API_SITES = {
    s1: { name: 'S1', api: 'https://s1.example/api?token=1' },
    s2: { name: 'S2', api: 'https://s2.example/api?token=2' },
    s3: { name: 'S3', api: 'https://s3.example/api?token=3' }
  };
  vm.runInContext(healthSrc, healthSandbox);

  const autopilotOut = await healthSandbox.window.SourceAutopilot.run({ force: true });
  assert.equal(autopilotOut, null);
  assert.equal(storage.getItem('sourceHealthHistoryV1'), '{}', '401 must not corrupt sourceHealthHistoryV1');
  assert.ok(fetchCount < 3, 'autopilot should abort remaining probes after auth expires');

  // Availability aborts after 401
  authed = true;
  let availFetches = 0;
  const availSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController,
    localStorage: makeStorage({ selectedAPIs: JSON.stringify(['s1', 's2', 's3']) }),
    setTimeout, clearTimeout,
    API_CONFIG: { search: { path: '?ac=videolist&wd=' } },
    API_SITES: {
      s1: { name: 'S1', api: 'https://s1.example/api?token=1' },
      s2: { name: 'S2', api: 'https://s2.example/api?token=2' },
      s3: { name: 'S3', api: 'https://s3.example/api?token=3' }
    },
    isAuthReadyForApp: () => authed,
    getApiSearchContext: id => ({ apiBaseUrl: `https://${id}.example/api?token=abc` }),
    fetchVodApiJson: async () => {
      availFetches++;
      authed = false;
      return null;
    }
  };
  availSandbox.window = availSandbox;
  vm.createContext(availSandbox);
  vm.runInContext(configSrc, availSandbox);
  vm.runInContext(availSrc, availSandbox);
  const availRes = await availSandbox.window.SourceAvailability.check({ title: '测试', year: '2025', kind: 'movie' });
  assert.equal(availRes, null);
  assert.equal(availFetches, 1);

  // Diagnostics calls handleAuthExpired on 401
  let expiredCalls = 0;
  const diagSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController, TextDecoder,
    setTimeout, clearTimeout,
    document: { addEventListener() {}, getElementById: () => null },
    window: {
      location: { search: '' },
      API_SITES: { s1: { name: 'S1', api: 'https://s1.example/api?token=xyz' } },
      handleAuthExpired: () => { expiredCalls++; }
    },
    fetch: async () => makeResponse('Unauthorized', { status: 401 })
  };
  diagSandbox.window.SourceUtils = healthSandbox.window.SourceUtils;
  vm.createContext(diagSandbox);
  vm.runInContext(diagSrc, diagSandbox);
  const diagRes = await vm.runInContext('getProxyDiagnostic(true)', diagSandbox);
  assert.equal(diagRes.state, 'warn');
  assert.equal(expiredCalls, 1);
});

// ---------------------------------------------------------------------------
// 3. P1 #7: Episode switch resets playbackPosition
// ---------------------------------------------------------------------------
test('v1.10.13 P1 #7: addToViewingHistory resets playbackPosition on episode change', async () => {
  const uiSrc = await read('js/ui.js');
  const storage = makeStorage({
    viewingHistory: JSON.stringify([{
      title: '剧集A',
      sourceName: 's1',
      showIdentifier: 's1_100',
      episodeIndex: 0,
      playbackPosition: 1200,
      url: 'player.html?id=100'
    }])
  });
  const sandbox = {
    localStorage: storage,
    Date, Math, JSON, Number, Array,
    isUiAuthBlocked: () => false,
    getViewingHistory: () => JSON.parse(storage.getItem('viewingHistory') || '[]'),
    window: {}
  };
  vm.createContext(sandbox);
  vm.runInContext(extractFunction(uiSrc, 'addToViewingHistory'), sandbox);

  // Switch Ep 1 (index 0 @ 1200s) -> Ep 2 (index 1 @ 0s)
  sandbox.addToViewingHistory({
    title: '剧集A',
    sourceName: 's1',
    showIdentifier: 's1_100',
    episodeIndex: 1,
    playbackPosition: 0,
    url: 'player.html?id=100&index=1'
  });
  let [entry] = JSON.parse(storage.getItem('viewingHistory'));
  assert.equal(entry.episodeIndex, 1);
  assert.equal(entry.playbackPosition, 0);

  // Same episode with playbackPosition <= 10 keeps existing saved position
  entry.playbackPosition = 300;
  storage.setItem('viewingHistory', JSON.stringify([entry]));
  sandbox.addToViewingHistory({
    title: '剧集A',
    sourceName: 's1',
    showIdentifier: 's1_100',
    episodeIndex: 1,
    playbackPosition: 5,
    url: 'player.html?id=100&index=1'
  });
  [entry] = JSON.parse(storage.getItem('viewingHistory'));
  assert.equal(entry.playbackPosition, 300);
});

// ---------------------------------------------------------------------------
// 4. P1 #8: SourceUtils.buildVodApiUrl & multi-slash trim in saveCustomApi
// ---------------------------------------------------------------------------
test('v1.10.13 P1 #8: buildVodApiUrl preserves query params across api/search/diagnostics and saveCustomApi trims slashes', async () => {
  const [configSrc, apiSrc, searchSrc, diagSrc, appSrc] = await Promise.all([
    read('js/config.js'),
    read('js/api.js'),
    read('js/search.js'),
    read('js/diagnostics.js'),
    read('js/app.js')
  ]);

  const seenUrls = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController, Response,
    setTimeout, clearTimeout,
    PROXY_URL: '/proxy/',
    location: { origin: 'https://tv.example' },
    M3U8_PATTERN: /\$https?:\/\/[^"'\s]+?\.m3u8/g,
    document: { addEventListener() {}, getElementById: () => null },
    fetch: async url => {
      seenUrls.push(String(url));
      return makeResponse({ code: 200, list: [{ vod_id: '1', vod_name: '测试', vod_play_url: '正片$https://cdn.example/a.m3u8' }] });
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.extendAPISites({ q1: { name: 'QuerySource', api: 'https://custom.example/vod.php?token=secret123' } });

  const built = sandbox.window.SourceUtils.buildVodApiUrl('https://custom.example/vod.php?token=secret123', { ac: 'videolist', pg: 2 });
  assert.equal(built, 'https://custom.example/vod.php?token=secret123&ac=videolist&pg=2');
  assert.equal(sandbox.window.SourceUtils.buildVodApiUrl('https://adult1.example/api', { ac: 'videolist', pg: 1 }), 'https://adult1.example/api?ac=videolist&pg=1');

  vm.runInContext(apiSrc, sandbox);
  await sandbox.handleApiRequest(new URL('https://tv.example/api/search?wd=Matrix&source=q1'));
  await sandbox.handleApiRequest(new URL('https://tv.example/api/detail?id=9&source=q1'));
  const decodedApiCalls = seenUrls.map(u => decodeURIComponent(u.replace('/proxy/', '')));
  assert.ok(decodedApiCalls.some(u => u.includes('token=secret123') && u.includes('ac=videolist') && u.includes('wd=Matrix') && (u.match(/\?/g) || []).length === 1));
  assert.ok(decodedApiCalls.some(u => u.includes('token=secret123') && u.includes('ac=videolist') && u.includes('ids=9') && (u.match(/\?/g) || []).length === 1));

  seenUrls.length = 0;
  vm.runInContext(searchSrc, sandbox);
  await sandbox.searchByAPIAndKeyWord('q1', 'Matrix');
  await sandbox.fetchLatestByAPI('q1', 3);
  const decodedSearchCalls = seenUrls.map(u => decodeURIComponent(u.replace('/proxy/', '')));
  assert.ok(decodedSearchCalls.some(u => u.includes('token=secret123') && u.includes('wd=Matrix') && (u.match(/\?/g) || []).length === 1));
  assert.ok(decodedSearchCalls.some(u => u.includes('token=secret123') && u.includes('pg=3') && (u.match(/\?/g) || []).length === 1));

  vm.runInContext(diagSrc, sandbox);
  const probe = vm.runInContext('resolveProxyProbeTarget()', sandbox);
  assert.equal(probe.url, 'https://custom.example/vod.php?token=secret123&ac=videolist&pg=1');

  // saveCustomApi trims multiple trailing slashes
  const storage = makeStorage();
  const nameEl = makeEl('customApiName'); nameEl.value = 'MyAPI';
  const urlEl = makeEl('customApiUrl'); urlEl.value = 'https://api.example/vod///';
  const detailEl = makeEl('customApiDetail'); detailEl.value = 'https://detail.example///';
  const adultEl = makeEl('customApiIsAdult'); adultEl.checked = false;
  const appSandbox = {
    customAPIs: [],
    selectedAPIs: [],
    editingCustomApiIndex: null,
    localStorage: storage,
    document: { getElementById: id => ({ customApiName: nameEl, customApiUrl: urlEl, customApiDetail: detailEl, customApiIsAdult: adultEl }[id] || null) },
    showToast() {}, renderCustomAPIsList() {}, updateSelectedApiCount() {}, checkAdultAPIsSelected() {},
    restoreAddCustomApiButtons() {}, resetCustomApiFormFields() {}, clearCustomSourceCaches() {},
    window: {}
  };
  vm.createContext(appSandbox);
  vm.runInContext(extractFunction(appSrc, 'saveCustomApi'), appSandbox);
  appSandbox.saveCustomApi(null);
  assert.equal(appSandbox.customAPIs[0].url, 'https://api.example/vod');
  assert.equal(appSandbox.customAPIs[0].detail, 'https://detail.example');
});

// ---------------------------------------------------------------------------
// 5. P1 #14: android-app.js triggerCheck(true) sets AUTO_CHECK_KEY
// ---------------------------------------------------------------------------
test('v1.10.13 P1 #14: manual check marks AUTO_CHECK_KEY so late whenAuthReady skips auto check', async () => {
  const androidSrc = await read('js/android-app.js');
  const session = makeStorage();
  const checkCalls = [];
  let deferredAuthCallback = null;
  const card = makeEl('androidAppSettingsCard');
  const checkBtn = makeEl('checkBtn');
  card.registerChild('.android-app-check-update', checkBtn);

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, navigator: { userAgent: 'LibreTVApp/1.2.7' },
    sessionStorage: session,
    document: {
      readyState: 'complete',
      activeElement: null,
      getElementById: id => (id === 'androidAppSettingsCard' ? card : null),
      querySelector: () => null,
      addEventListener() {}
    },
    LibreTVApp: {
      siteUrl: () => 'https://tv.example',
      version: () => '1.2.7',
      checkAppUpdate: manual => checkCalls.push(Boolean(manual)),
      startAppUpdate() {}
    },
    whenAuthReady: cb => { deferredAuthCallback = cb; }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(androidSrc, sandbox);

  checkBtn.click();
  assert.deepEqual(checkCalls, [true]);
  assert.equal(session.getItem('libretvAppUpdateAutoCheckedV1'), '1');

  // Late auth ready must NOT fire silent auto-check
  deferredAuthCallback?.();
  assert.deepEqual(checkCalls, [true]);
});

// ---------------------------------------------------------------------------
// 6. P2 #2: version-check.js guards transient /api/auth/status error
// ---------------------------------------------------------------------------
test('v1.10.13 P2 #2: version-check skips GitHub fetch when auth state has error until stealth check returns false', async () => {
  const versionSrc = await read('js/version-check.js');
  let fetchCalls = 0;

  async function runCase(sessionResult) {
    fetchCalls = 0;
    let authCb = null;
    const sandbox = {
      console: { log() {}, warn() {}, error() {} },
      URL, AbortController, Date,
      setTimeout, clearTimeout,
      document: {
        addEventListener() {},
        getElementById: () => null,
        querySelector: () => null,
        createElement: () => makeEl()
      },
      localStorage: makeStorage(),
      whenAuthReady: cb => { authCb = cb; },
      getAuthState: () => ({ ready: true, configured: true, authenticated: true, error: true, allowed: true }),
      checkSession: async () => sessionResult,
      fetch: async () => {
        fetchCalls++;
        return makeResponse('202701010000');
      }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(versionSrc, sandbox);
    vm.runInContext('initVersionCheck()', sandbox);
    authCb({ waited: false });
    await new Promise(r => setTimeout(r, 20));
    return fetchCalls;
  }

  assert.equal(await runCase({ error: true }), 0, 'transient error must skip remote check');
  assert.equal(await runCase({ configured: true, authenticated: true, stealth: true }), 0, 'stealth=true must skip remote check');
  assert.ok((await runCase({ configured: true, authenticated: true, stealth: false })) > 0, 'explicit stealth=false proceeds');
});

// ---------------------------------------------------------------------------
// 7. P2 #14: Adult notice filtering, Douban interleaving/signal/poster/reset
// ---------------------------------------------------------------------------
test('v1.10.13 P2 #14: autopilot hides adult notices under yellow filter and douban interleaves/aborts/restores poster/resets filter', async () => {
  const [configSrc, healthSrc, doubanSrc] = await Promise.all([
    read('js/config.js'),
    read('js/source-health.js'),
    read('js/douban.js')
  ]);

  // Autopilot notice filters adult sources when yellow filter is ON
  const noticeEl = makeEl('sourceAutopilotNotice');
  const storage = makeStorage({
    yellowFilterEnabled: 'true',
    selectedAPIs: JSON.stringify(['norm1']),
    sourceAutopilotV1: JSON.stringify({
      disabled: {
        adult1: { at: Date.now(), reason: '离线', replacement: '' },
        norm2: { at: Date.now(), reason: '离线', replacement: 'adult2' }
      },
      suggestions: ['adult2', 'norm3']
    })
  });
  const healthSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController, TextDecoder, TextEncoder,
    performance: { now: () => 0 },
    localStorage: storage,
    navigator: { onLine: true },
    location: { origin: 'https://tv.example' },
    document: {
      readyState: 'complete',
      addEventListener() {},
      getElementById: id => (id === 'sourceAutopilotNotice' ? noticeEl : null),
      querySelectorAll: () => [],
      createElement: tag => makeEl(tag)
    },
    setTimeout, clearTimeout
  };
  healthSandbox.window = healthSandbox;
  vm.createContext(healthSandbox);
  vm.runInContext(configSrc, healthSandbox);
  healthSandbox.window.API_SITES = {
    norm1: { name: '普通1', api: 'https://n1.example' },
    norm2: { name: '普通2', api: 'https://n2.example' },
    norm3: { name: '普通3', api: 'https://n3.example' },
    adult1: { name: '成人1', api: 'https://a1.example', adult: true },
    adult2: { name: '成人2', api: 'https://a2.example', adult: true }
  };
  vm.runInContext(healthSrc, healthSandbox);
  healthSandbox.window.SourceAutopilot.renderNotice();

  const renderedText = noticeEl.children.map(row => row.children[0].textContent).join(' | ');
  assert.equal(renderedText.includes('成人1'), false);
  assert.equal(renderedText.includes('成人2'), false);
  assert.equal(renderedText.includes('普通2'), true);
  assert.equal(renderedText.includes('普通3'), true);

  // Douban adult feed interleaves sources & threads AbortSignal
  const signals = [];
  const doubanResults = makeEl('douban-results');
  const doubanTags = makeEl('douban-tags');
  let filterOpen = true;
  const doubanSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, AbortController, setTimeout, clearTimeout,
    localStorage: makeStorage({ doubanEnabled: 'true' }),
    API_SITES: { a1: { name: 'A1' }, a2: { name: 'A2' } },
    normalizeImageUrl: v => v,
    escapeHtmlAttr: v => String(v),
    showToast() {},
    fetchLatestByAPI: async (id, _page, signal) => {
      signals.push(signal);
      return Array.from({ length: 20 }, (_, i) => ({ vod_id: `${id}_${i}`, vod_name: `${id}-${i}`, source_code: id }));
    },
    document: {
      addEventListener() {},
      getElementById: id => ({ 'douban-results': doubanResults, 'douban-tags': doubanTags }[id] || null),
      createElement: tag => makeEl(tag),
      createDocumentFragment: () => ({ children: [], appendChild(c) { this.children.push(c); return c; } })
    },
    window: {
      shouldShowAdultRecommendTag: () => true,
      getSelectedAdultApiIds: () => ['a1', 'a2'],
      DoubanFilter: {
        readState: () => ({ open: filterOpen, movie: {}, tv: {} }),
        writeState: s => { filterOpen = s.open; },
        renderPanel() {},
        buildTagUrl: () => 'https://douban.example/tag',
        mapRecommend: () => ({ subjects: [], total: 0 })
      },
      SourceAvailability: {
        check: async () => true,
        coverOf: () => 'https://cdn.example/poster.jpg',
        clearQueue() {}
      },
      setImageProxyFallback() {}
    }
  };
  doubanSandbox.window.document = doubanSandbox.document;
  vm.createContext(doubanSandbox);
  vm.runInContext(doubanSrc, doubanSandbox);

  await vm.runInContext('renderAdultRecommend(4, 0, () => true)', doubanSandbox);
  assert.equal(signals.length, 2);
  assert.ok(signals.every(s => s && typeof s.aborted === 'boolean'));
  const cardIds = doubanResults.children[0].children.map(c => c.innerHTML);
  assert.ok(cardIds[0].includes('a1-0'));
  assert.ok(cardIds[1].includes('a2-0'));
  assert.ok(cardIds[2].includes('a1-1'));
  assert.ok(cardIds[3].includes('a2-1'));

  // Default poster swap restores onerror and removes placeholder markers/object-contain
  const img = makeEl('poster', { classes: ['object-contain'], dataset: { proxyFallbackTried: 'true', isPlaceholder: 'true' } });
  img.onerror = null;
  const card = makeEl('card');
  card.registerChild('img', img);
  vm.runInContext('checkDoubanCardAvailability', doubanSandbox)(card, { title: 'Test', cover: 'https://img9.doubanio.com/f/movie/default.png' }, doubanResults);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(img.src, 'https://cdn.example/poster.jpg');
  assert.equal(img.dataset.proxyFallbackTried, undefined);
  assert.equal(img.dataset.isPlaceholder, undefined);
  assert.equal(img.classList.contains('object-contain'), false);
  assert.equal(img.classList.contains('object-cover'), true);
  assert.equal(typeof img.onerror, 'function');

  // resetTagsToDefault closes filter mode
  assert.equal(filterOpen, true);
  vm.runInContext('fetch = async () => ({ ok: true, status: 200, json: async () => ({ subjects: [] }) }); resetTagsToDefault();', doubanSandbox);
  assert.equal(filterOpen, false);
});

// ---------------------------------------------------------------------------
// 8. P2 #15: CSS #toast z-index, exportConfig, hookInput, diagnostics 4096B,
//            playFromHistory watch.html, config-manager episodeIndex >= 0,
//            app.js keydown + orderIndex
// ---------------------------------------------------------------------------
test('v1.10.13 P2 #15: toast z-index, exportConfig MIME/catch, hookInput preserve, diag 4096B, watch.html, episodeIndex, keydown, order', async () => {
  const [stylesCss, modalsCss, appSrc, diagSrc, uiSrc, cfgSrc] = await Promise.all([
    read('css/styles.css'),
    read('css/modals.css'),
    read('js/app.js'),
    read('js/diagnostics.js'),
    read('js/ui.js'),
    read('js/config-manager.js')
  ]);

  assert.match(stylesCss, /#toast\s*\{[^}]*z-index:\s*10020\s*;/);
  assert.equal(modalsCss.includes('.speed-indicator'), false, '.speed-indicator must be removed from css/modals.css');

  // app.js keydown + !e.isComposing and orderIndex missing -> MAX_SAFE_INTEGER
  assert.match(appSrc, /addEventListener\('keydown',\s*function\s*\(e\)\s*\{\s*if\s*\(e\.key === 'Enter' && !e\.isComposing\)/);
  assert.match(appSrc, /return idx === -1 \? Number\.MAX_SAFE_INTEGER : idx;/);

  // exportConfig catches errors & saveStringAsFile passes application/json Blob type
  const toastMsgs = [];
  const blobTypes = [];
  class FakeBlob { constructor(_parts, opts) { blobTypes.push(opts?.type); } }
  const appSandbox = {
    console: { log() {}, warn() {}, error() {} },
    Blob: FakeBlob,
    JSON, String, setTimeout,
    buildConfigExport: async () => { throw new Error('sha256 missing'); },
    showToast: (msg, type) => toastMsgs.push({ msg, type }),
    document: { createElement: () => makeEl(), body: { appendChild() {}, removeChild() {} } },
    window: { URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} } }
  };
  vm.createContext(appSandbox);
  vm.runInContext(`${extractFunction(appSrc, 'exportConfig')}\n${extractFunction(appSrc, 'saveStringAsFile')}`, appSandbox);
  await appSandbox.exportConfig();
  assert.equal(toastMsgs.length, 1);
  assert.equal(toastMsgs[0].type, 'error');
  appSandbox.saveStringAsFile('{}', 'cfg.json');
  assert.equal(blobTypes[0], 'application/json;charset=utf-8');

  // hookInput preserves early value without dispatching synthetic input
  let backingVal = 'early user input';
  let inputEvents = 0;
  function FakeHTMLInputElement() {}
  Object.defineProperty(FakeHTMLInputElement.prototype, 'value', {
    get() { return backingVal; },
    set(v) { backingVal = v; },
    configurable: true
  });
  const searchInput = Object.create(FakeHTMLInputElement.prototype);
  searchInput.dispatchEvent = () => { inputEvents++; };
  const hookSandbox = {
    HTMLInputElement: FakeHTMLInputElement,
    Event: class { constructor(type) { this.type = type; } },
    document: { getElementById: () => searchInput }
  };
  vm.createContext(hookSandbox);
  vm.runInContext(extractFunction(appSrc, 'hookInput'), hookSandbox);
  hookSandbox.hookInput();
  assert.equal(searchInput.value, 'early user input');
  assert.equal(inputEvents, 0);

  // diagnostics.js reads up to 4096 bytes so "class" (>512B) before "list" passes
  const bigClassPrefix = JSON.stringify({ code: 1, class: Array.from({ length: 40 }, (_, i) => ({ type_id: i, type_name: `Category_${i}` })), list: [{ vod_id: 1 }] });
  assert.ok(bigClassPrefix.indexOf('"list"') > 512 && bigClassPrefix.indexOf('"list"') < 4096);
  const diagSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController, TextDecoder,
    setTimeout, clearTimeout,
    document: { addEventListener() {}, getElementById: () => null },
    window: { location: { search: '' }, API_SITES: { s1: { name: 'S1', api: 'https://s1.example/api' } } },
    fetch: async () => makeResponse(bigClassPrefix, { status: 200, headers: { 'Content-Type': 'application/json' } })
  };
  vm.createContext(diagSandbox);
  vm.runInContext(diagSrc, diagSandbox);
  const diagRes = await vm.runInContext('getProxyDiagnostic(true)', diagSandbox);
  assert.equal(diagRes.state, 'ok');

  // playFromHistory does not nest watch.html without ?url= inside player.html?url=
  let assignedUrl = '';
  const uiSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController, JSON, Math, String, Number, Array, Object,
    localStorage: makeStorage(),
    location: { origin: 'https://tv.example' },
    window: {
      location: { origin: 'https://tv.example', pathname: '/', search: '', assign: u => { assignedUrl = u; } }
    },
    showToast() {},
    getSafeHistoryUrl: u => u
  };
  vm.createContext(uiSandbox);
  vm.runInContext(`let playFromHistorySeq = 0; let playFromHistoryController = null; let activePlayFromHistoryKey = '';\n${extractFunction(uiSrc, 'playFromHistory')}`, uiSandbox);
  await uiSandbox.playFromHistory('watch.html?id=42&source=s1', '测试', 2, 50);
  assert.ok(assignedUrl === 'https://tv.example/watch.html?id=42&source=s1&index=2&position=50&returnUrl=https%3A%2F%2Ftv.example%2F&title=%E6%B5%8B%E8%AF%95' || assignedUrl.startsWith('watch.html?'), `Expected watch.html redirect, got ${assignedUrl}`);
  assert.equal(assignedUrl.includes('player.html'), false);

  // config-manager.js rejects negative episodeIndex
  const cfgSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, JSON, Date, Set, Object, Array, Number, String, Boolean,
    localStorage: makeStorage(),
    window: { location: { origin: 'https://tv.example' } },
    sha256: async () => 'abc'
  };
  vm.createContext(cfgSandbox);
  vm.runInContext(cfgSrc, cfgSandbox);
  assert.equal(cfgSandbox.window.isValidConfigValue('viewingHistory', JSON.stringify([{ url: 'player.html?id=1', episodeIndex: -1 }])), false);
  assert.equal(cfgSandbox.window.isValidConfigValue('viewingHistory', JSON.stringify([{ url: 'player.html?id=1', episodeIndex: 0 }])), true);
  const migrated = await cfgSandbox.window.validateAndMigrateConfig({
    name: 'LibreTV-Settings',
    version: '2.0.0',
    data: { viewingHistory: JSON.stringify([{ url: 'player.html?id=1', episodeIndex: -2 }, { url: 'player.html?id=2', episodeIndex: 1 }]) }
  });
  const savedHist = JSON.parse(migrated.data.viewingHistory);
  assert.equal(savedHist.length, 1);
  assert.equal(savedHist[0].url, 'player.html?id=2');
});

// ---------------------------------------------------------------------------
// 9. P2 #16: tv-mode.js closes cast panel, shortcut help & disclaimer cleanly
// ---------------------------------------------------------------------------
test('v1.10.13 P2 #16: tv-mode back() delegates to AppCast.closePanel, shortcutHelp.close, and notifyDisclaimerClosed', async () => {
  const tvSrc = await read('js/tv-mode.js');

  function runBack({ selectors = {}, byId = {}, appCastClose, shortcutClose, notifyDisclaimer }) {
    const sandbox = {
      navigator: { userAgent: 'Mozilla/5.0' },
      location: { search: '' },
      localStorage: makeStorage(),
      getComputedStyle: () => ({ display: 'flex', visibility: 'visible' }),
      document: {
        documentElement: { classList: makeClassList() },
        body: {},
        querySelector: sel => selectors[sel] || null,
        querySelectorAll: () => [],
        getElementById: id => byId[id] || null
      },
      window: {
        addEventListener() {},
        AppCast: appCastClose ? { closePanel: appCastClose } : undefined,
        notifyDisclaimerClosed: notifyDisclaimer
      },
      shortcutHelp: shortcutClose ? { close: shortcutClose } : undefined,
      setTimeout, clearTimeout
    };
    vm.createContext(sandbox);
    vm.runInContext(tvSrc, sandbox);
    return sandbox.window.LibreTVBack();
  }

  let castClosed = 0;
  const castEl = makeEl('cast', { hidden: false });
  assert.equal(runBack({ selectors: { '.cast-panel-backdrop:not([hidden])': castEl }, appCastClose: () => { castClosed++; } }), true);
  assert.equal(castClosed, 1);

  let helpClosed = 0;
  const helpEl = makeEl('help', { hidden: false });
  assert.equal(runBack({ selectors: { '.player-shortcut-help:not([hidden])': helpEl }, shortcutClose: () => { helpClosed++; } }), true);
  assert.equal(helpClosed, 1);

  let disclaimerClosed = 0;
  const discEl = makeEl('disclaimerModal', { style: { display: 'flex' } });
  discEl.getBoundingClientRect = () => ({ width: 100, height: 100 });
  assert.equal(runBack({ byId: { disclaimerModal: discEl }, notifyDisclaimer: () => { disclaimerClosed++; } }), true);
  assert.equal(discEl.style.display, 'none');
  assert.equal(disclaimerClosed, 1);
});

// ---------------------------------------------------------------------------
// 10. Verifier #461 regressions: benchmark catch authExpired, aborted toast,
//     and buildVodApiUrl relative-URL query merging
// ---------------------------------------------------------------------------
test('v1.10.13 verifier #461: benchmark catch rethrows authExpired, aborted skips toast, buildVodApiUrl merges relative query params', async () => {
  const [configSrc, healthSrc] = await Promise.all([read('js/config.js'), read('js/source-health.js')]);

  // 1) Relative URL & no-URL fallback replace overlapping query params and preserve #hash
  for (const withUrl of [true, false]) {
    const cfgSandbox = {
      console: { log() {}, warn() {}, error() {} },
      URL: withUrl ? URL : undefined,
      URLSearchParams: withUrl ? URLSearchParams : undefined
    };
    cfgSandbox.window = cfgSandbox;
    vm.createContext(cfgSandbox);
    vm.runInContext(configSrc, cfgSandbox);
    const merged = cfgSandbox.window.SourceUtils.buildVodApiUrl(
      '/api/vod?token=1&ac=list&tag=a&tag=b#top',
      { ac: 'videolist', wd: '三体' }
    );
    assert.equal(merged, `/api/vod?token=1&ac=videolist&tag=a&tag=b&wd=${encodeURIComponent('三体')}#top`);
  }

  // 2) probeBenchmarkSource search-loop catch rethrows authExpired even with null signal,
  //    and manual benchmark button suppresses "测速完成" toast when aborted/auth-blocked
  let authed = true;
  let fetchCalls = 0;
  const toasts = [];
  const benchBtn = makeEl('sourceBenchmarkButton');
  benchBtn.textContent = '开始测速';
  const healthSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController, TextDecoder, TextEncoder,
    performance: { now: () => 5 },
    localStorage: makeStorage({ selectedAPIs: JSON.stringify(['s1', 's2']) }),
    navigator: { onLine: true, connection: { saveData: true } },
    location: { origin: 'https://tv.example' },
    document: {
      readyState: 'complete',
      addEventListener() {},
      getElementById: id => (id === 'sourceBenchmarkButton' ? benchBtn : null),
      querySelectorAll: () => []
    },
    setTimeout, clearTimeout,
    isAuthReadyForApp: () => authed,
    showToast: (msg, type) => toasts.push({ msg, type }),
    getApiSearchContext: id => ({ apiBaseUrl: `https://${id}.example/api` }),
    fetchVodApiJson: async () => {
      fetchCalls++;
      authed = false;
      throw new Error('HTTP 401');
    }
  };
  healthSandbox.window = healthSandbox;
  vm.createContext(healthSandbox);
  vm.runInContext(configSrc, healthSandbox);
  healthSandbox.window.extendAPISites({
    s1: { name: 'S1', api: 'https://s1.example/api' },
    s2: { name: 'S2', api: 'https://s2.example/api' }
  });
  vm.runInContext(healthSrc, healthSandbox);

  const probeSandbox = {
    performance: { now: () => 5 },
    Date, Error, String, Array,
    API_CONFIG: { search: { path: '?ac=videolist&wd=', headers: {} } },
    BENCHMARK_PROBE_QUERIES: ['繁花'],
    BENCHMARK_PROBE_TIMEOUT_MS: 8000,
    FORBIDDEN: /forbid/i,
    UNREACHABLE: '无法访问',
    benchmarkAbortController: { abort() { abortedByProbe++; } },
    isAdultSource: () => false,
    isAuthBlocked: () => !authed,
    buildVodApiUrl: cfgUrl => cfgUrl,
    linkBenchmarkSignal: () => ({ signal: null, dispose() {} }),
    firstEpisodeUrl: () => '',
    window: {
      getApiSearchContext: id => ({ apiBaseUrl: `https://${id}.example/api` }),
      fetchVodApiJson: async () => {
        fetchCalls++;
        authed = false;
        throw new Error('HTTP 401');
      }
    }
  };
  let abortedByProbe = 0;
  vm.createContext(probeSandbox);
  vm.runInContext(extractFunction(healthSrc, 'probeBenchmarkSource'), probeSandbox);
  await assert.rejects(
    () => probeSandbox.probeBenchmarkSource('s1', { signal: null, light: true }),
    err => err?.authExpired === true
  );
  assert.equal(fetchCalls, 1);
  assert.equal(abortedByProbe, 1);

  // Manual benchmark button click when aborted by auth expiry emits zero "测速完成" toast
  authed = true;
  fetchCalls = 0;
  toasts.length = 0;
  benchBtn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(toasts.length, 0, `expected no toast on auth-aborted benchmark, got ${JSON.stringify(toasts)}`);
  assert.equal(fetchCalls, 1, 'benchmark should stop after first 401 throw without hitting s2');
  assert.equal(vm.runInContext('Boolean(window.SourceBenchmark)', healthSandbox), true);
  // Also confirm summaryText returns '' when outcome.aborted is true
  const sumSandbox = {
    sites: () => ({}),
    isYellowFilterOn: () => true,
    sourceName: id => id
  };
  vm.createContext(sumSandbox);
  vm.runInContext(extractFunction(healthSrc, 'summaryText'), sumSandbox);
  assert.equal(sumSandbox.summaryText({ aborted: true, changed: false }, 'manual'), '');
});
