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
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key)
  };
}

function loadPlayerHlsHandler(playerSrc, enhSrc, {
  url = 'https://cdn.example/live.m3u8',
  origin = 'https://tv.example'
} = {}) {
  const helperStart = playerSrc.indexOf('function isSameOriginAuthUrl(rawUrl)');
  const helperEnd = playerSrc.indexOf('\nasync function resolvePlayableEpisodeFromDetail', helperStart);
  assert.ok(helperStart > 0 && helperEnd > helperStart, 'isSameOriginAuthUrl helper must exist');

  const handlerStart = playerSrc.indexOf('hls.on(Hls.Events.ERROR, function (event, data) {');
  const handlerEnd = playerSrc.indexOf('\n                // 监听分段加载事件', handlerStart);
  assert.ok(handlerStart > 0 && handlerEnd > handlerStart, 'HLS ERROR handler must exist');

  const enhSandbox = { window: {}, console, URL, localStorage: makeStorage(), location: { origin } };
  vm.runInNewContext(enhSrc, enhSandbox);

  const loadingEl = { style: { display: 'flex' } };
  const shownErrors = [];
  const scheduled = [];
  const actions = [];
  let authExpiredCalls = 0;
  let errorCallback = null;

  const hlsMock = {
    on(_evt, fn) { errorCallback = fn; },
    startLoad() { actions.push('startLoad'); },
    recoverMediaError() { actions.push('recoverMediaError'); },
    swapAudioCodec() { actions.push('swapAudioCodec'); }
  };

  const sandbox = {
    URL,
    location: { origin },
    Hls: {
      Events: { ERROR: 'ERROR' },
      ErrorTypes: {
        NETWORK_ERROR: 'networkError',
        MEDIA_ERROR: 'mediaError',
        KEY_SYSTEM_ERROR: 'keySystemError',
        OTHER_ERROR: 'otherError'
      }
    },
    hls: hlsMock,
    currentHls: hlsMock,
    url,
    playbackStarted: false,
    errorCount: 0,
    bufferAppendErrorCount: 0,
    errorDisplayed: false,
    hlsNetworkRetryTimer: null,
    recovery: enhSandbox.window.PlayerEnhancements.createPlaybackRecovery(),
    startupRecovery: enhSandbox.window.PlayerEnhancements.createPlaybackRecovery({ maxNetworkRetries: 2, maxMediaRecoveries: 3 }),
    document: { getElementById: id => (id === 'player-loading' ? loadingEl : null) },
    setPlayerLoading: visible => { loadingEl.style.display = visible ? 'flex' : 'none'; },
    window: { location: { origin }, handleAuthExpired: () => { authExpiredCalls++; } },
    classifyPlaybackError: (data, ctx) => ({ details: data.details || data.type, code: data?.response?.code, url: ctx.url }),
    showError: err => shownErrors.push(err),
    recoverMidPlayback: () => actions.push('recoverMidPlayback'),
    clearTimeout: () => {},
    setTimeout: (fn, delay) => { scheduled.push({ fn, delay }); return scheduled.length; }
  };
  vm.createContext(sandbox);
  vm.runInContext(playerSrc.slice(helperStart, helperEnd), sandbox);
  vm.runInContext(playerSrc.slice(handlerStart, handlerEnd), sandbox);

  return {
    emit: data => errorCallback('ERROR', data),
    loadingEl,
    shownErrors,
    scheduled,
    actions,
    getAuthExpiredCalls: () => authExpiredCalls,
    getErrorCount: () => sandbox.errorCount,
    sandbox
  };
}

// ---------------------------------------------------------------------------
// 1. Direct upstream 401 must NOT trigger handleAuthExpired(); same-origin /proxy/ & /api/ must
// ---------------------------------------------------------------------------
test('v1.9.3 player.js HLS 401 only logs out on same-origin /proxy/ or /api/', async () => {
  const [playerSrc, enhSrc] = await Promise.all([read('js/player.js'), read('js/player-enhancements.js')]);

  // Direct third-party CDN 401: must NOT log out, must immediately show error
  const direct = loadPlayerHlsHandler(playerSrc, enhSrc, { url: 'https://cdn.example/live.m3u8' });
  direct.emit({ fatal: true, type: 'networkError', details: 'manifestLoadError', response: { code: 401 } });
  assert.equal(direct.getAuthExpiredCalls(), 0, 'direct CDN 401 must not trigger handleAuthExpired');
  assert.equal(direct.shownErrors.length, 1, 'direct CDN 401 must immediately show playback error');
  assert.equal(direct.scheduled.length, 0, 'direct CDN 401 must not schedule retries');

  // Same-origin playlist URL but cross-origin failing fragment URL (data.context.url)
  const crossFrag = loadPlayerHlsHandler(playerSrc, enhSrc, { url: '/proxy/https%3A%2F%2Fcdn.example%2Fmaster.m3u8' });
  crossFrag.emit({
    fatal: true,
    type: 'networkError',
    details: 'fragLoadError',
    context: { url: 'https://evil-cdn.example/seg1.ts' },
    response: { code: 401 }
  });
  assert.equal(crossFrag.getAuthExpiredCalls(), 0);
  assert.equal(crossFrag.shownErrors.length, 1);

  // Deceptive same-origin path prefix (/proxy-other/) and cross-origin /proxy/
  for (const fakeUrl of ['https://tv.example/proxy-other/x', 'https://evil.example/proxy/x']) {
    const h = loadPlayerHlsHandler(playerSrc, enhSrc, { url: fakeUrl });
    h.emit({ fatal: true, type: 'networkError', response: { code: 401 } });
    assert.equal(h.getAuthExpiredCalls(), 0, `must not log out for ${fakeUrl}`);
    assert.equal(h.shownErrors.length, 1);
  }

  // Same-origin relative and absolute /proxy/ 401 MUST log out and hide loading
  for (const proxyUrl of [
    '/proxy/https%3A%2F%2Fcdn.example%2Flive.m3u8',
    'https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Flive.m3u8',
    '/api/detail?id=1'
  ]) {
    const h = loadPlayerHlsHandler(playerSrc, enhSrc, { url: proxyUrl });
    h.emit({ fatal: true, type: 'networkError', response: { code: 401 } });
    assert.equal(h.loadingEl.style.display, 'none');
    assert.equal(h.getAuthExpiredCalls(), 1, `must log out for ${proxyUrl}`);
    assert.equal(h.shownErrors.length, 0);
  }
});

test('v1.9.3 player-download.js 401 only logs out on same-origin /proxy/ or /api/', async () => {
  const [enhSrc, dlSrc] = await Promise.all([read('js/player-enhancements.js'), read('js/player-download.js')]);
  let authExpired = 0;
  let fetchCalls = 0;
  let mockFetch = async () => { throw new Error('unconfigured'); };

  const sandbox = {
    console,
    URL,
    Blob,
    Uint8Array,
    TextDecoder,
    AbortController,
    location: { origin: 'https://tv.example' },
    setTimeout: (fn, ms, ...args) => { const id = setTimeout(fn, ms, ...args); id.unref?.(); return id; },
    clearTimeout,
    fetch: async (...args) => { fetchCalls++; return mockFetch(...args); },
    document: {
      createElement: () => ({ click() {}, remove() {} }),
      body: { appendChild() {} }
    }
  };
  sandbox.window = Object.assign(sandbox, { handleAuthExpired: () => { authExpired++; } });
  vm.createContext(sandbox);
  vm.runInContext(enhSrc, sandbox);
  vm.runInContext(dlSrc, sandbox);
  const { createJob } = sandbox.window.PlayerDownload.logic;

  // Direct CDN m3u8 segment 401: no retry, no logout
  fetchCalls = 0;
  authExpired = 0;
  mockFetch = async url => {
    if (String(url).endsWith('.m3u8')) {
      return new Response('#EXTM3U\n#EXTINF:5,\nseg.ts\n', { status: 200 });
    }
    return { ok: false, status: 401, url: String(url), body: { cancel: async () => {} } };
  };
  await assert.rejects(
    () => createJob({ url: 'https://cdn.example/auth.m3u8', fileName: 'ep', format: 'ts' }).promise,
    /HTTP 401/
  );
  assert.equal(fetchCalls, 2, '401 must not retry');
  assert.equal(authExpired, 0, 'direct CDN 401 must not trigger handleAuthExpired');

  // Same-origin /proxy/ segment 401: no retry, triggers logout
  fetchCalls = 0;
  authExpired = 0;
  mockFetch = async url => {
    if (String(url).includes('auth.m3u8')) {
      return new Response('#EXTM3U\n#EXTINF:5,\n/proxy/https%3A%2F%2Fcdn.example%2Fseg.ts\n', { status: 200 });
    }
    return { ok: false, status: 401, body: { cancel: async () => {} } };
  };
  await assert.rejects(
    () => createJob({ url: '/proxy/https%3A%2F%2Fcdn.example%2Fauth.m3u8', fileName: 'ep', format: 'ts' }).promise,
    /HTTP 401/
  );
  assert.equal(fetchCalls, 2);
  assert.equal(authExpired, 1, 'same-origin /proxy/ 401 must trigger handleAuthExpired');

  // Direct MP4 stream via showSaveFilePicker
  sandbox.window.showSaveFilePicker = async () => ({
    createWritable: async () => ({ write: async () => {}, close: async () => {}, abort: async () => {} })
  });
  authExpired = 0;
  mockFetch = async url => ({ ok: false, status: 401, url: String(url), body: { cancel: async () => {} } });
  await assert.rejects(
    () => createJob({ url: 'https://cdn.example/movie.mp4', fileName: 'm', format: 'mp4' }).promise,
    /HTTP 401/
  );
  assert.equal(authExpired, 0, 'direct MP4 401 must not log out');

  authExpired = 0;
  mockFetch = async () => ({ ok: false, status: 401, url: 'https://tv.example/proxy/movie.mp4', body: { cancel: async () => {} } });
  await assert.rejects(
    () => createJob({ url: '/proxy/https%3A%2F%2Fcdn.example%2Fmovie.mp4', fileName: 'm', format: 'mp4' }).promise,
    /HTTP 401/
  );
  assert.equal(authExpired, 1, 'proxied MP4 401 must log out');
});

// ---------------------------------------------------------------------------
// 2. switchToResource preserves returnUrl & load filters lastPageUrl
// ---------------------------------------------------------------------------
test('v1.9.3 player.js load filters lastPageUrl and switchToResource preserves returnUrl', async () => {
  const playerSrc = await read('js/player.js');
  const navEnd = playerSrc.indexOf('// =================================');
  assert.ok(navEnd > 0);
  const navSnippet = playerSrc.slice(0, navEnd);

  const loadHandlers = [];
  const storage = makeStorage();
  const loc = { origin: 'https://tv.example', href: 'https://tv.example/player.html?source=a&id=1', search: '?source=a&id=1' };
  const sandbox = {
    URL,
    URLSearchParams,
    console,
    DEFAULT_SELECTED_APIS: [],
    localStorage: storage,
    document: { referrer: '' },
    location: loc,
    history: { back() {} },
    window: {
      location: loc,
      history: { back() {} },
      self: null,
      top: null,
      addEventListener(type, fn) { if (type === 'load') loadHandlers.push(fn); }
    }
  };
  sandbox.window.self = sandbox.window;
  sandbox.window.top = sandbox.window;
  vm.createContext(sandbox);
  vm.runInContext(navSnippet, sandbox);

  // Valid same-origin non-player referrer is saved
  sandbox.document.referrer = 'https://tv.example/s=%E4%B8%89%E4%BD%93';
  loadHandlers[0]();
  assert.equal(storage.getItem('lastPageUrl'), 'https://tv.example/s=%E4%B8%89%E4%BD%93');

  // Player / watch / cross-origin referrers must NOT overwrite lastPageUrl
  for (const badReferrer of [
    'https://tv.example/player.html?source=old&id=9',
    'https://tv.example/watch.html?title=old',
    'https://tv.example/player?source=old',
    'https://evil.example/s=phish'
  ]) {
    sandbox.document.referrer = badReferrer;
    loadHandlers[0]();
    assert.equal(storage.getItem('lastPageUrl'), 'https://tv.example/s=%E4%B8%89%E4%BD%93', `must ignore ${badReferrer}`);
  }

  // goBack() ignores stale player.html in lastPageUrl
  storage.setItem('lastPageUrl', 'https://tv.example/player.html?source=dead');
  sandbox.document.referrer = '';
  loc.href = 'https://tv.example/player.html?source=b&id=2';
  loc.search = '?source=b&id=2';
  sandbox.goBack({ preventDefault() {} });
  assert.equal(loc.href, '/', 'goBack must not jump to stale player.html');

  // Test switchToResource() preserving explicit returnUrl or falling back to safe lastPageUrl
  const switchStart = playerSrc.indexOf('async function switchToResource(sourceKey, vodId)');
  const switchEnd = playerSrc.indexOf('\nfunction syncFullscreenOrientation()', switchStart);
  assert.ok(switchStart > 0 && switchEnd > switchStart);
  vm.runInContext(playerSrc.slice(switchStart, switchEnd), Object.assign(sandbox, {
    closeModal() {},
    getCurrentPlaybackPosition: () => 12,
    saveCurrentProgress() {},
    showLoading() {},
    hideLoading() {},
    showToast() {},
    getDetailApiParamsForSource: () => '&source=b',
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        episodes: ['https://cdn.example/ep1.m3u8'],
        episodeNames: ['第1集'],
        videoInfo: { title: '三体' }
      })
    }),
    isSameOriginAuthUrl: () => true,
    QuickPlay: {
      resolveSwitchIndex: async () => 0,
      historyInfo: () => ({ episodeName: '第1集' }),
      logic: { episodeKey: label => String(label || '').trim() }
    },
    currentVideoTitle: '三体',
    EpisodeContext: { write() {} }
  }));

  // Case A: explicit returnUrl preserved across switch
  loc.search = '?source=a&id=1&year=2023&kind=tv&returnUrl=' + encodeURIComponent('https://tv.example/s=%E4%B8%89%E4%BD%93');
  loc.href = 'https://tv.example/player.html' + loc.search;
  await sandbox.switchToResource('b', '2');
  const destA = new URL(loc.href);
  assert.equal(destA.pathname, '/player.html');
  assert.equal(destA.searchParams.get('returnUrl'), 'https://tv.example/s=%E4%B8%89%E4%BD%93');
  assert.equal(destA.searchParams.get('year'), '2023');
  assert.equal(destA.searchParams.get('kind'), 'tv');

  // Case B: no returnUrl -> inherit verified same-origin non-player lastPageUrl
  storage.setItem('lastPageUrl', 'https://tv.example/s=%E7%B9%81%E8%8A%B1');
  loc.search = '?source=a&id=1';
  loc.href = 'https://tv.example/player.html' + loc.search;
  await sandbox.switchToResource('b', '3');
  assert.equal(new URL(loc.href).searchParams.get('returnUrl'), 'https://tv.example/s=%E7%B9%81%E8%8A%B1');

  // Case C: poisoned lastPageUrl (player.html) must NOT be inherited
  storage.setItem('lastPageUrl', 'https://tv.example/player.html?source=dead');
  loc.search = '?source=a&id=1';
  loc.href = 'https://tv.example/player.html' + loc.search;
  await sandbox.switchToResource('b', '4');
  assert.equal(new URL(loc.href).searchParams.get('returnUrl'), null);
});

// ---------------------------------------------------------------------------
// 3. Unified isYellowFilterEnabled, choose() preserves unprobed groups, manual preempts weekly
// ---------------------------------------------------------------------------
test('v1.9.3 unified isYellowFilterEnabled defaults to true and only false disables it', async () => {
  const [configSrc, availSrc, quickSrc, recSrc] = await Promise.all([
    read('js/config.js'),
    read('js/source-availability.js'),
    read('js/quick-play.js'),
    read('js/player-recommendations.js')
  ]);

  const storage = makeStorage();
  const sandbox = {
    console,
    URL,
    URLSearchParams,
    location: { origin: 'https://tv.example', href: 'https://tv.example/' },
    localStorage: storage,
    document: { addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    navigator: { onLine: true },
    setTimeout,
    clearTimeout,
    AbortController
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);

  assert.equal(typeof sandbox.window.isYellowFilterEnabled, 'function');
  assert.equal(sandbox.window.isYellowFilterEnabled(), true, 'missing key defaults to true');
  assert.equal(sandbox.window.isYellowFilterEnabled(makeStorage({ yellowFilterEnabled: 'true' })), true);
  assert.equal(sandbox.window.isYellowFilterEnabled(makeStorage({ yellowFilterEnabled: 'false' })), false);
  assert.equal(sandbox.window.isYellowFilterEnabled({ getItem() { throw new Error('blocked'); } }), true);

  // Verify consumer modules default to filtered=true when key is missing
  sandbox.API_SITES = {
    safe: { name: 'Safe', api: 'https://safe.example/api' },
    adult: { name: 'Adult', api: 'https://adult.example/api', adult: true }
  };
  sandbox.getApiSearchContext = id => ({ apiBaseUrl: sandbox.API_SITES[id].api });
  storage.setItem('selectedAPIs', JSON.stringify(['safe', 'adult']));

  const probedAvail = [];
  sandbox.fetchVodApiJson = async url => {
    probedAvail.push(url);
    return { list: [] };
  };
  vm.runInContext(availSrc, sandbox);
  await sandbox.SourceAvailability.check({ title: '测试片', year: '2024', kind: 'movie' });
  assert.equal(probedAvail.some(u => u.includes('adult.example')), false, 'source-availability must skip adult when key is unset');

  // Verify quick-play and player-recommendations use isYellowFilterEnabled fallback !== 'false'
  assert.match(quickSrc, /isYellowFilterEnabled/);
  assert.match(quickSrc, /safeGetItem\('yellowFilterEnabled'\)\s*!==\s*'false'/);
  assert.match(recSrc, /isYellowFilterEnabled/);
  assert.match(recSrc, /localStorage\.getItem\('yellowFilterEnabled'\)\s*!==\s*'false'/);
});

test('v1.9.3 source-health choose() preserves unprobed groups and manual preempts weekly benchmark', async () => {
  const [configSrc, healthSrc] = await Promise.all([read('js/config.js'), read('js/source-health.js')]);
  const storage = makeStorage({ selectedAPIs: JSON.stringify(['n1', 'n2', 'a1']) });
  const apiSites = {
    n1: { name: 'N1', api: 'https://n1.example/api' },
    n2: { name: 'N2', api: 'https://n2.example/api' },
    n3: { name: 'N3', api: 'https://n3.example/api' },
    a1: { name: 'A1', api: 'https://a1.example/api', adult: true }
  };

  let releaseWeekly;
  const weeklyGate = new Promise(resolve => { releaseWeekly = resolve; });
  let weeklyAborted = false;
  let callIndex = 0;

  const sandbox = {
    console,
    URL,
    Date,
    performance: { now: () => Date.now() },
    localStorage: storage,
    navigator: { onLine: true, connection: { saveData: true } },
    document: { readyState: 'loading', addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    setTimeout: (fn, ms) => (ms >= 8000 ? 1 : setTimeout(fn, ms)),
    clearTimeout,
    AbortController,
    getApiSearchContext: id => (apiSites[id] ? { apiBaseUrl: apiSites[id].api } : null),
    fetchVodApiJson: async (url, _headers, signal) => {
      const idx = ++callIndex;
      if (idx <= 3) {
        return new Promise((resolve, reject) => {
          const onAbort = () => {
            weeklyAborted = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          signal?.addEventListener('abort', onAbort, { once: true });
          weeklyGate.then(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve({ list: [{ vod_id: '1', vod_play_url: '第1集$https://cdn.example/1.m3u8' }] });
          });
        });
      }
      // Manual run: n3 is fastest, n1/n2 are slower/dead
      if (url.includes('n2.example')) return null;
      return { list: [{ vod_id: '1', vod_play_url: '第1集$https://cdn.example/1.m3u8' }] };
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.API_SITES = apiSites;
  sandbox.window.DEFAULT_SELECTED_APIS = ['n1'];
  vm.runInContext(healthSrc, sandbox);

  // 3a) Unprobed adult group must be preserved (not cleared to [])
  const preservedAdult = sandbox.SourceBenchmark.logic.choose({
    results: {
      n1: { ok: true, kbps: 100 },
      n2: { ok: false, reason: '无法访问' },
      n3: { ok: true, kbps: 3000 }
    },
    siteMap: apiSites,
    selected: ['n1', 'n2', 'a1'],
    pick: 2
  });
  assert.deepEqual(plain(preservedAdult.selected), ['n3', 'n1', 'a1'], 'unprobed adult source a1 must remain selected');

  // Unprobed normal group preserves normal sources when only adult sources are probed
  const preservedNormal = sandbox.SourceBenchmark.logic.choose({
    results: { a1: { ok: true, kbps: 1000 } },
    siteMap: apiSites,
    selected: ['n1', 'a1'],
    pick: 2
  });
  assert.deepEqual(plain(preservedNormal.selected), ['n1', 'a1']);

  // 3b) Manual optimize preempts in-flight weekly benchmark instead of returning weekly outcome
  const weeklyPromise = sandbox.SourceBenchmark.optimize({ mode: 'weekly' });
  await new Promise(resolve => setTimeout(resolve, 15));
  const manualPromise = sandbox.SourceBenchmark.optimize({ mode: 'manual' });
  releaseWeekly();
  const [weeklyOutcome, manualOutcome] = await Promise.all([weeklyPromise, manualPromise]);

  assert.equal(weeklyAborted, true, 'weekly benchmark signal must be aborted by manual optimize');
  assert.equal(weeklyOutcome.aborted, true);
  assert.equal(manualOutcome.mode, 'manual');
  assert.equal(manualOutcome.aborted, undefined);
  assert.equal(JSON.parse(storage.getItem('sourceBenchmarkV1')).mode, 'manual');
  assert.ok(JSON.parse(storage.getItem('selectedAPIs')).includes('a1'), 'manual run must preserve unprobed adult source');
  assert.ok(JSON.parse(storage.getItem('selectedAPIs')).includes('n3'), 'manual run must pick n3');
  assert.equal(JSON.parse(storage.getItem('selectedAPIs')).includes('n2'), false, 'manual run must drop failed n2');
});

// ---------------------------------------------------------------------------
// 4. Non-WebKit episode switch cleans notice/danmaku and rearms 10s hint timer
// ---------------------------------------------------------------------------
test('v1.9.3 playEpisode on non-WebKit hides notice, clears/aborts danmaku, ignores stale onPartial, and rearms loadingHintTimer', async () => {
  const playerSrc = await read('js/player.js');
  const armStart = playerSrc.indexOf('function armLoadingHintTimer()');
  const armEnd = playerSrc.indexOf('\nlet hlsNetworkRetryTimer', armStart);
  const clearDmStart = playerSrc.indexOf('function clearDanmaku()');
  const clearDmEnd = playerSrc.indexOf('\nasync function showDanmaku', clearDmStart);
  const pauseStart = playerSrc.indexOf('function runProgrammaticPause(');
  const pauseEnd = playerSrc.indexOf('\nfunction loadM3u8IntoVideo(', pauseStart);
  const switchStart = playerSrc.indexOf('function switchEpisodeSource(url)');
  const switchEnd = playerSrc.indexOf('\n// 初始化播放器', switchStart);
  const playStart = playerSrc.indexOf('function playEpisode(index)');
  const playEnd = playerSrc.indexOf('\n// 播放上一集', playStart);
  assert.ok(armStart > 0 && armEnd > armStart);
  assert.ok(clearDmStart > 0 && clearDmEnd > clearDmStart);
  assert.ok(pauseStart > 0 && pauseEnd > pauseStart);
  assert.ok(switchStart > 0 && switchEnd > switchStart);
  assert.ok(playStart > 0 && playEnd > playStart);

  const loadingEl = { style: { display: 'none' }, innerHTML: '' };
  const errorEl = { style: { display: 'none' } };
  const timers = [];
  let noticeHidden = 0;
  let pluginLoads = 0;
  let pluginHides = 0;
  let showDanmakuCalls = 0;
  let switchSetterCalled = false;
  const oldController = new AbortController();
  const loc = { href: 'https://tv.example/player.html?url=https%3A%2F%2Fcdn.example%2F1.m3u8&index=0' };

  const artMock = {
    type: 'm3u8',
    option: { url: 'https://cdn.example/1.m3u8' },
    notice: { show: '' },
    loading: { show: false },
    video: { paused: true, currentTime: 0, src: 'https://cdn.example/1.m3u8', removeAttribute() { this.src = ''; }, load() {} },
    set switch(_v) { switchSetterCalled = true; }
  };
  const sandbox = {
    URL,
    AbortController,
    isWebkit: false,
    art: artMock,
    episodeSwitchToken: 0,
    initialAutoplayAttempted: false,
    userPaused: false,
    programmaticPauseDepth: 0,
    ignoreNextPauseEvent: false,
    currentEpisodes: ['https://cdn.example/1.m3u8', 'https://cdn.example/2.mp4'],
    currentEpisodeNames: ['第1集', '第2集'],
    currentEpisodeIndex: 0,
    currentVideoUrl: 'https://cdn.example/1.m3u8',
    videoHasEnded: false,
    playbackRestoreApplied: true,
    preferredRateApplied: true,
    autoplayMutedNoticeCleanup: null,
    autoplayMutedNoticeShown: true,
    progressSaveInterval: null,
    saveHistoryTimer: null,
    playNextTimer: null,
    loadingHintTimer: null,
    danmakuState: {
      key: '剧名|2024|0',
      controller: oldController,
      result: { siteName: 'old', raw: [{ text: 'stale' }] },
      status: 'old 1 条',
      queued: new Set(['1|stale']),
      breaks: [{ duration: 5 }],
      timing: 'sig',
      generation: 1,
      shownAt: 99,
      lastLazyCheck: 50
    },
    danmakuPlugin: {
      load: () => { pluginLoads++; },
      hide: () => { pluginHides++; }
    },
    playbackNotice: { hide: () => { noticeHidden++; } },
    nextEpisodeCard: { reset() {} },
    resetEpisodePlaybackState() {},
    clearPlaybackTimers() {
      if (sandbox.loadingHintTimer) {
        clearTimeout(sandbox.loadingHintTimer);
        sandbox.loadingHintTimer = null;
      }
    },
    destroyProgressPreview() {},
    destroyCurrentHls() {},
    isM3u8StreamUrl: u => u.endsWith('.m3u8'),
    tryStartPlayback() {},
    updateEpisodeInfo() {},
    updateButtonStates() {},
    renderEpisodes() {},
    saveToHistory() {},
    saveCurrentProgress() {},
    showDanmaku: () => { showDanmakuCalls++; },
    window: {
      location: loc,
      history: { replaceState() {} },
      QuickPlay: { stop() {} },
      LibreTVCast: { active: false }
    },
    document: {
      getElementById: id => (id === 'player-loading' ? loadingEl : id === 'error' ? errorEl : null)
    },
    escapeHtmlAttr: s => String(s),
    setPlayerLoading: (visible, msg) => {
      loadingEl.style.display = visible ? 'flex' : 'none';
      if (visible && typeof msg === 'string') loadingEl.innerHTML = `<div class="loading-spinner"></div><div>${msg}</div>`;
    },
    setTimeout: (fn, delay) => {
      const entry = { fn, delay, cleared: false };
      timers.push(entry);
      return entry;
    },
    clearTimeout: entry => { if (entry) entry.cleared = true; }
  };
  vm.createContext(sandbox);
  vm.runInContext(playerSrc.slice(armStart, armEnd), sandbox);
  vm.runInContext(playerSrc.slice(clearDmStart, clearDmEnd), sandbox);
  vm.runInContext(playerSrc.slice(pauseStart, pauseEnd), sandbox);
  vm.runInContext(playerSrc.slice(switchStart, switchEnd), sandbox);
  vm.runInContext(playerSrc.slice(playStart, playEnd), sandbox);

  sandbox.playEpisode(1);

  assert.equal(noticeHidden, 1, 'playbackNotice must hide immediately on episode switch');
  assert.equal(oldController.signal.aborted, true, 'old danmaku controller must abort immediately');
  assert.equal(sandbox.danmakuState.key, '');
  assert.equal(sandbox.danmakuState.result, null);
  assert.equal(sandbox.danmakuState.queued.size, 0);
  assert.equal(pluginLoads, 1, 'danmakuPlugin.load() must clear queue');
  assert.equal(pluginHides, 1, 'danmakuPlugin.hide() must hide stale comments');
  assert.equal(artMock.type, 'auto');
  assert.equal(switchSetterCalled, false, 'non-WebKit switch must not use art.switch setter');
  assert.equal(artMock.option.url, 'https://cdn.example/2.mp4');
  assert.equal(artMock.video.src, 'https://cdn.example/2.mp4');
  assert.equal(showDanmakuCalls, 0);

  // Loading hint timer must be re-armed for 10s
  const hintTimer = timers.find(t => t.delay === 10000 && !t.cleared);
  assert.ok(hintTimer, '10s loadingHintTimer must be re-armed on switchEpisodeSource');
  loadingEl.style.display = 'flex';
  hintTimer.fn();
  assert.match(loadingEl.innerHTML, /视频加载时间较长/);

  // Verify loadDanmakuForCurrentEpisode ignores stale onPartial/then after controller abort
  assert.match(
    playerSrc,
    /onPartial:\s*partial\s*=>\s*\{\s*if\s*\(controller\.signal\.aborted\s*\|\|\s*danmakuState\.controller\s*!==\s*controller\s*\|\|\s*danmakuState\.key\s*!==\s*key\)\s*return;/
  );
  assert.match(
    playerSrc,
    /\.then\(result\s*=>\s*\{\s*if\s*\(controller\.signal\.aborted\s*\|\|\s*danmakuState\.controller\s*!==\s*controller\s*\|\|\s*danmakuState\.key\s*!==\s*key\)\s*return;/
  );
});

// ---------------------------------------------------------------------------
// 5. Startup fatal HLS error recovery unified with createPlaybackRecovery()
// ---------------------------------------------------------------------------
test('v1.9.3 startup fatal HLS errors reuse createPlaybackRecovery and show error immediately on default', async () => {
  const [playerSrc, enhSrc] = await Promise.all([read('js/player.js'), read('js/player-enhancements.js')]);

  // default (KEY_SYSTEM_ERROR / OTHER_ERROR): immediate showError on first fatal error
  for (const type of ['keySystemError', 'otherError']) {
    const h = loadPlayerHlsHandler(playerSrc, enhSrc);
    h.emit({ fatal: true, type, details: `${type}Details` });
    assert.equal(h.shownErrors.length, 1, `${type} must show error immediately`);
    assert.equal(h.actions.length, 0);
  }

  // NETWORK_ERROR: 2 backoff retries (1s, 2s) then giveUp -> showError
  const net = loadPlayerHlsHandler(playerSrc, enhSrc);
  net.emit({ fatal: true, type: 'networkError', details: 'fragLoadError', response: { code: 500 } });
  net.emit({ fatal: true, type: 'networkError', details: 'fragLoadError', response: { code: 500 } });
  assert.deepEqual(net.scheduled.map(s => s.delay), [1000, 2000]);
  assert.equal(net.shownErrors.length, 0);
  net.emit({ fatal: true, type: 'networkError', details: 'fragLoadError', response: { code: 500 } });
  assert.equal(net.shownErrors.length, 1, '3rd fatal startup networkError must give up and show error');

  // MEDIA_ERROR: recoverMediaError, rapid repeat swaps audio codec, then gives up after 3 recoveries
  const media = loadPlayerHlsHandler(playerSrc, enhSrc);
  media.emit({ fatal: true, type: 'mediaError', details: 'bufferAppendError' });
  media.emit({ fatal: true, type: 'mediaError', details: 'bufferAppendError' });
  media.emit({ fatal: true, type: 'mediaError', details: 'bufferAppendError' });
  assert.deepEqual(media.actions, [
    'recoverMediaError',
    'swapAudioCodec',
    'recoverMediaError',
    'swapAudioCodec',
    'recoverMediaError'
  ]);
  assert.equal(media.shownErrors.length, 0);
  media.emit({ fatal: true, type: 'mediaError', details: 'bufferAppendError' });
  assert.equal(media.shownErrors.length, 1, '4th fatal startup mediaError must show error');
});
