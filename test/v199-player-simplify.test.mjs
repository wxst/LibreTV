import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

function extractFunction(source, name) {
  const signature = `function ${name}(`;
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `function ${name} not found`);
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function createBaseSandbox(extra = {}) {
  const storage = new Map();
  const sandbox = {
    console,
    URL,
    URLSearchParams,
    AbortController,
    DOMException,
    TextDecoder,
    performance,
    setTimeout,
    clearTimeout,
    navigator: { onLine: true, connection: {}, language: 'zh-CN' },
    location: { origin: 'https://tv.example', href: 'https://tv.example/player.html', search: '' },
    document: { readyState: 'loading', addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k)
    },
    ...extra
  };
  sandbox.window = sandbox.window || sandbox;
  vm.createContext(sandbox);
  return sandbox;
}

test('v1.9.9 SourceUtils centralizes parseProxyUrl, linkSignals, isSameOriginAuthUrl, isDirectPlayableUrl and escapeHtml', async () => {
  const configSrc = await read('js/config.js');
  const sandbox = createBaseSandbox();
  vm.runInContext(configSrc, sandbox);
  const { SourceUtils } = sandbox.window;

  assert.equal(typeof SourceUtils.parseProxyUrl, 'function');
  assert.equal(typeof SourceUtils.linkSignals, 'function');
  assert.equal(typeof SourceUtils.isSameOriginAuthUrl, 'function');
  assert.equal(typeof SourceUtils.isDirectPlayableUrl, 'function');
  assert.equal(typeof SourceUtils.escapeHtml, 'function');
  assert.equal(SourceUtils.isDirectPlayableUrl, SourceUtils.isPlayableMediaUrl);
  assert.equal(SourceUtils.escapeHtml, sandbox.window.escapeHtmlAttr);
  assert.equal(sandbox.window.escapeHtml, sandbox.window.escapeHtmlAttr);
  assert.equal(SourceUtils.escapeHtml('<a href="x">\'&</a>'), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&lt;/a&gt;');

  // parseProxyUrl validation, explicit baseOrigin, and protocol-relative bypass guard
  const encoded = encodeURIComponent('https://cdn.example/v/index.m3u8?k=1');
  assert.equal(SourceUtils.parseProxyUrl(`/proxy/${encoded}`).targetUrl, 'https://cdn.example/v/index.m3u8?k=1');
  assert.equal(SourceUtils.parseProxyUrl(`https://tv.example/proxy/${encoded}`).proxyUrl, `https://tv.example/proxy/${encoded}`);
  assert.equal(SourceUtils.parseProxyUrl(`https://other.example/proxy/${encoded}`), null);
  assert.equal(SourceUtils.parseProxyUrl(`//other.example/proxy/${encoded}`), null);
  assert.equal(SourceUtils.parseProxyUrl(`https://custom.example/proxy/${encoded}`, 'https://custom.example').targetUrl, 'https://cdn.example/v/index.m3u8?k=1');
  assert.equal(SourceUtils.parseProxyUrl(`https://tv.example/proxy/${encoded}`, 'https://custom.example'), null);
  assert.equal(SourceUtils.parseProxyUrl(`//other.example/proxy/${encoded}`, ''), null);
  assert.equal(SourceUtils.parseProxyUrl(`/\\evil.host/proxy/${encoded}`, ''), null);
  assert.equal(SourceUtils.parseProxyUrl(`\\\\evil.host/proxy/${encoded}`, ''), null);
  assert.equal(SourceUtils.parseProxyUrl(`ftp://evil.host/proxy/${encoded}`, ''), null);
  assert.equal(SourceUtils.parseProxyUrl(`file:///proxy/${encoded}`, ''), null);
  assert.equal(SourceUtils.parseProxyUrl(`http://libretv.local/proxy/${encoded}`, ''), null);
  assert.equal(SourceUtils.parseProxyUrl(`ws://tv.example/proxy/${encoded}`, 'ws://tv.example'), null);
  assert.equal(SourceUtils.parseProxyUrl(`https://tv.example/proxy/${encoded}`, 'ws://tv.example'), null);
  assert.equal(SourceUtils.parseProxyUrl(`/proxy/${encoded}`, '').proxyUrl, `/proxy/${encoded}`);
  assert.equal(SourceUtils.parseProxyUrl('/proxy/seg.ts'), null);
  assert.equal(SourceUtils.parseProxyUrl('/proxy/javascript%3Aalert(1)'), null);
  assert.equal(SourceUtils.parseProxyUrl('/proxy/'), null);
  assert.equal(SourceUtils.parseProxyUrl('/proxy/%E0%A4%A'), null);

  // isSameOriginAuthUrl validation & explicit baseOrigin
  assert.equal(SourceUtils.isSameOriginAuthUrl('/proxy/abc'), true);
  assert.equal(SourceUtils.isSameOriginAuthUrl('/proxy'), true);
  assert.equal(SourceUtils.isSameOriginAuthUrl('/api/detail?id=1'), true);
  assert.equal(SourceUtils.isSameOriginAuthUrl('/api'), true);
  assert.equal(SourceUtils.isSameOriginAuthUrl('https://tv.example/proxy/abc'), true);
  assert.equal(SourceUtils.isSameOriginAuthUrl('/proxy-other/abc'), false);
  assert.equal(SourceUtils.isSameOriginAuthUrl('/api2/foo'), false);
  assert.equal(SourceUtils.isSameOriginAuthUrl('//other.example/proxy/abc'), false);
  assert.equal(SourceUtils.isSameOriginAuthUrl('https://other.example/api/detail'), false);
  assert.equal(SourceUtils.isSameOriginAuthUrl('javascript:alert(1)'), false);
  assert.equal(SourceUtils.isSameOriginAuthUrl('https://custom.example/proxy/abc', 'https://custom.example'), true);
  assert.equal(SourceUtils.isSameOriginAuthUrl('/proxy/abc', ''), false);

  // isDirectPlayableUrl
  assert.equal(SourceUtils.isDirectPlayableUrl('https://cdn.example/a.m3u8?token=1'), true);
  assert.equal(SourceUtils.isDirectPlayableUrl('https://cdn.example/share/123'), false);
  assert.equal(SourceUtils.isDirectPlayableUrl('javascript:alert(1).m3u8'), false);

  // linkSignals supports variadic signals, array + timeout, and legacy (signal, timeoutMs)
  const s1 = new AbortController();
  const s2 = new AbortController();
  const multi = SourceUtils.linkSignals(s1.signal, s2.signal);
  assert.equal(multi.signal.aborted, false);
  assert.equal(typeof multi.cleanup, 'function');
  assert.equal(multi.dispose, multi.cleanup);
  s2.abort();
  assert.equal(multi.signal.aborted, true);
  assert.equal(multi.aborted, true);
  assert.equal(multi.timedOut(), false);
  multi.cleanup();

  const already = new AbortController();
  already.abort();
  const preAborted = SourceUtils.linkSignals(already.signal, new AbortController().signal);
  assert.equal(preAborted.aborted, true);
  assert.equal(preAborted.timedOut(), false);
  preAborted.cleanup();

  const timed = SourceUtils.linkSignals([new AbortController().signal], 20);
  await new Promise(resolve => setTimeout(resolve, 45));
  assert.equal(timed.aborted, true);
  assert.equal(timed.timedOut(), true);
  timed.cleanup();

  // Early external abort clears timer and sibling signal listeners; non-finite/huge timeouts never overflow to 0ms
  let setTimerCalls = 0;
  let clearTimerCalls = 0;
  const timerSandbox = createBaseSandbox({
    setTimeout: (fn, ms) => { setTimerCalls += 1; return { fn, ms }; },
    clearTimeout: () => { clearTimerCalls += 1; }
  });
  vm.runInContext(configSrc, timerSandbox);
  let removedListeners = 0;
  const siblingSig = {
    aborted: false,
    addEventListener() {},
    removeEventListener() { removedListeners += 1; }
  };
  const triggerAbort = new AbortController();
  const earlyLinked = timerSandbox.window.SourceUtils.linkSignals(triggerAbort.signal, siblingSig, 5000);
  assert.equal(setTimerCalls, 1);
  triggerAbort.abort();
  assert.equal(earlyLinked.aborted, true);
  assert.equal(earlyLinked.timedOut(), false);
  assert.equal(clearTimerCalls, 1, 'early abort must clear pending timeout immediately');
  assert.equal(removedListeners, 1, 'early abort must detach sibling abort listeners immediately');

  const infLinked = timerSandbox.window.SourceUtils.linkSignals(new AbortController().signal, Infinity);
  assert.equal(setTimerCalls, 1, 'Infinity timeout must not schedule a 32-bit overflowing timer');
  assert.equal(infLinked.aborted, false);
  assert.equal(infLinked.timedOut(), false);
  infLinked.cleanup();
  const hugeLinked = timerSandbox.window.SourceUtils.linkSignals(new AbortController().signal, 1e15);
  assert.equal(setTimerCalls, 1, 'out-of-range timeout must not schedule an overflowing timer');
  hugeLinked.cleanup();

  // Graceful without AbortController
  const noAbortSandbox = createBaseSandbox({ AbortController: undefined });
  vm.runInContext(configSrc, noAbortSandbox);
  const noopLink = noAbortSandbox.window.SourceUtils.linkSignals(null, 0);
  assert.equal(noopLink.signal, undefined);
  assert.equal(noopLink.aborted, false);
  noopLink.cleanup();
});

test('v1.9.9 player/source modules delegate to SourceUtils and remove duplicate definitions', async () => {
  const [configSrc, apiSrc, healthSrc, speedSrc, availSrc, enhSrc, statsSrc, dlSrc, playerSrc] = await Promise.all([
    read('js/config.js'),
    read('js/api.js'),
    read('js/source-health.js'),
    read('js/source-speed.js'),
    read('js/source-availability.js'),
    read('js/player-enhancements.js'),
    read('js/player-stats.js'),
    read('js/player-download.js'),
    read('js/player.js')
  ]);

  // Duplicates deleted outright where config.js is always loaded first
  assert.doesNotMatch(healthSrc, /function parseProxyUrl\(/);
  assert.doesNotMatch(healthSrc, /function linkSignals\(/);
  assert.doesNotMatch(availSrc, /function linkSignals\(/);
  assert.doesNotMatch(apiSrc, /function isDirectPlayableUrl\(/);
  assert.doesNotMatch(apiSrc, /const isDirectPlayableUrl\s*=/);
  assert.doesNotMatch(playerSrc, /SourceSpeed\.linkSignals/);
  assert.doesNotMatch(playerSrc, /replace\(\/第0\*\(\\d\+\)\[集话期\]\/g/);

  // Runtime spy verification across consumers loaded after config.js
  const calls = { parseProxy: 0, linkSignals: 0, sameOriginAuth: 0, directPlayable: 0, escapeHtml: 0 };
  const baseFetch = async () => new Response('passthrough', { status: 200 });
  const sandbox = createBaseSandbox({
    Request,
    Response,
    Headers,
    fetch: baseFetch,
    Blob,
    Uint8Array,
    document: {
      readyState: 'loading',
      addEventListener() {},
      getElementById: () => null,
      querySelectorAll: () => [],
      createElement: () => ({
        className: '',
        hidden: false,
        dataset: {},
        innerHTML: '',
        setAttribute() {},
        addEventListener() {},
        removeEventListener() {},
        remove() {}
      })
    }
  });
  vm.runInContext(configSrc, sandbox);
  const utils = sandbox.window.SourceUtils;
  const orig = { ...utils };
  utils.parseProxyUrl = (...args) => { calls.parseProxy += 1; return orig.parseProxyUrl(...args); };
  utils.linkSignals = (...args) => { calls.linkSignals += 1; return orig.linkSignals(...args); };
  utils.isSameOriginAuthUrl = (...args) => { calls.sameOriginAuth += 1; return orig.isSameOriginAuthUrl(...args); };
  utils.isDirectPlayableUrl = (...args) => { calls.directPlayable += 1; return orig.isDirectPlayableUrl(...args); };
  utils.escapeHtml = (...args) => { calls.escapeHtml += 1; return orig.escapeHtml(...args); };

  vm.runInContext(apiSrc, sandbox);
  vm.runInContext(healthSrc, sandbox);
  vm.runInContext(speedSrc, sandbox);
  vm.runInContext(availSrc, sandbox);
  vm.runInContext(enhSrc, sandbox);
  vm.runInContext(statsSrc, sandbox);
  vm.runInContext(dlSrc, sandbox);

  // api.js delegates isDirectPlayableUrl
  sandbox.extractPlayableEpisodes({ vod_play_from: 'hls', vod_play_url: '正片$https://cdn.example/a.m3u8' });
  assert.ok(calls.directPlayable >= 1);

  // source-speed.js delegates parseProxyUrl & linkSignals
  const speedGuard = sandbox.window.SourceSpeed.linkSignals(null, 100);
  speedGuard.cleanup();
  assert.equal(calls.linkSignals, 1);

  // player-enhancements.js delegates parseProxyUrl & escapeHtml
  const enhBefore = calls.escapeHtml;
  sandbox.window.PlayerUrlUtils.parseProxyUrl(`/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`);
  const host = { appendChild() {}, classList: { add() {}, remove() {} } };
  sandbox.window.PlayerEnhancements.createShortcutHelp(host);
  assert.ok(calls.parseProxy >= 1);
  assert.ok(calls.escapeHtml > enhBefore);

  // player-stats.js delegates escapeHtml
  const statsBefore = calls.escapeHtml;
  const rowsEl = { innerHTML: '', querySelectorAll: () => [] };
  const panelEl = {
    hidden: true,
    dataset: {},
    setAttribute() {},
    querySelector: sel => (sel === '.player-stats-rows' ? rowsEl : null),
    addEventListener() {},
    removeEventListener() {},
    remove() {}
  };
  const statsSandbox = createBaseSandbox({
    document: { createElement: () => panelEl },
    window: { SourceUtils: utils, escapeHtmlAttr: utils.escapeHtml, escapeHtml: utils.escapeHtml, devicePixelRatio: 1 }
  });
  vm.runInContext(statsSrc, statsSandbox);
  const stats = statsSandbox.window.PlayerStats.createPanel(
    { appendChild() {}, clientWidth: 1280, clientHeight: 720 },
    { getVideo: () => ({ currentTime: 10, duration: 100, volume: 1, muted: false, playbackRate: 1 }), getHls: () => null, getTracker: () => null, getInfo: () => ({ title: '<b>X</b>' }) }
  );
  stats.show();
  stats.destroy();
  assert.ok(calls.escapeHtml > statsBefore);
  assert.ok(rowsEl.innerHTML.includes('&lt;b&gt;X&lt;/b&gt;'));

  // player-download.js delegates parseProxyUrl & isSameOriginAuthUrl
  const dlBeforeParse = calls.parseProxy;
  const dlBeforeAuth = calls.sameOriginAuth;
  sandbox.window.PlayerDownload.logic.resolveUrl('seg.ts', `/proxy/${encodeURIComponent('https://cdn.example/v/index.m3u8')}`);
  assert.ok(calls.parseProxy > dlBeforeParse);
  const dlFetchSandbox = createBaseSandbox({
    Blob,
    Uint8Array,
    fetch: async () => ({ ok: false, status: 401, url: 'https://tv.example/proxy/x', body: { cancel: async () => {} } }),
    window: {
      location: { origin: 'https://tv.example' },
      SourceUtils: utils,
      PlayerUrlUtils: sandbox.window.PlayerUrlUtils,
      handleAuthExpired() {}
    }
  });
  vm.runInContext(dlSrc, dlFetchSandbox);
  await assert.rejects(
    () => dlFetchSandbox.window.PlayerDownload.logic.createJob({ url: '/proxy/https%3A%2F%2Fcdn.example%2Fa.m3u8', fileName: 'ep', format: 'ts' }).promise,
    /HTTP 401/
  );
  assert.ok(calls.sameOriginAuth > dlBeforeAuth);

  // player.js delegates isSameOriginAuthUrl & isDirectPlayableVideoUrl
  const playerHelpers = [
    extractFunction(playerSrc, 'isDirectPlayableVideoUrl'),
    extractFunction(playerSrc, 'isSameOriginAuthUrl')
  ].join('\n');
  vm.runInContext(playerHelpers, sandbox);
  const beforeAuth = calls.sameOriginAuth;
  const beforePlay = calls.directPlayable;
  assert.equal(sandbox.isSameOriginAuthUrl('/proxy/abc'), true);
  assert.equal(sandbox.isDirectPlayableVideoUrl('https://cdn.example/v.m3u8'), true);
  assert.equal(calls.sameOriginAuth, beforeAuth + 1);
  assert.equal(calls.directPlayable, beforePlay + 1);

  // Standalone player-enhancements.js, player-download.js and source-speed.js reject backslash/scheme/ws bypasses
  const badUrls = [
    '/proxy/seg.ts',
    `//evil.example/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`,
    `/\\evil.host/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`,
    `\\\\evil.host/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`,
    `ftp://evil.host/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`,
    `file:///proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`,
    `http://libretv.local/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`
  ];
  const standaloneEnh = createBaseSandbox({ location: undefined });
  vm.runInContext(enhSrc, standaloneEnh);
  for (const bad of badUrls) {
    assert.equal(standaloneEnh.window.PlayerUrlUtils.parseProxyUrl(bad), null, `enhancements rejected ${bad}`);
  }
  const standaloneEnhWs = createBaseSandbox({ location: { origin: 'ws://tv.example' } });
  vm.runInContext(enhSrc, standaloneEnhWs);
  assert.equal(standaloneEnhWs.window.PlayerUrlUtils.parseProxyUrl(`ws://tv.example/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`), null);

  const standaloneDl = createBaseSandbox({ location: undefined, window: {} });
  vm.runInContext(dlSrc, standaloneDl);
  const proxiedBase = `/proxy/${encodeURIComponent('https://cdn.example/v/index.m3u8')}`;
  for (const bad of badUrls.slice(1)) {
    const resolvedBase = standaloneDl.window.PlayerDownload.logic.resolveUrl('b.ts', bad);
    assert.ok(!resolvedBase.includes(encodeURIComponent('https://cdn.example/a.m3u8')), `download must not unwrap invalid base ${bad}`);
  }
  for (const httpLike of [badUrls[1], badUrls[2], badUrls[3], badUrls[6]]) {
    assert.ok(
      standaloneDl.window.PlayerDownload.logic.resolveUrl(httpLike, proxiedBase).startsWith('/proxy/http'),
      `download must re-wrap rejected proxy candidate ${httpLike}`
    );
  }
  const standaloneDlWs = createBaseSandbox({ location: { origin: 'ws://tv.example' }, window: {} });
  vm.runInContext(dlSrc, standaloneDlWs);
  assert.equal(
    standaloneDlWs.window.PlayerDownload.logic.resolveUrl('b.ts', `ws://tv.example/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`),
    `ws://tv.example/proxy/b.ts`
  );

  let speedSetTimers = 0;
  let speedClearTimers = 0;
  const standaloneSpeed = createBaseSandbox({
    location: undefined,
    window: { ProxyAuth: { addAuthToProxyUrl: async u => u } },
    setTimeout: (fn, ms) => { speedSetTimers += 1; return { fn, ms }; },
    clearTimeout: () => { speedClearTimers += 1; },
    fetch: async () => new Response('#EXTM3U\n#EXTINF:6,\n/\\evil.host/proxy/https%3A%2F%2Fcdn.example%2Fa.ts\n', {
      status: 200,
      headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
    })
  });
  vm.runInContext(speedSrc, standaloneSpeed);
  const speedOuter = new AbortController();
  const speedLink = standaloneSpeed.window.SourceSpeed.linkSignals(speedOuter.signal, 5000);
  assert.equal(typeof speedLink.cleanup, 'function');
  assert.equal(speedSetTimers, 1);
  speedOuter.abort();
  assert.equal(speedLink.aborted, true);
  assert.equal(speedLink.timedOut(), false);
  assert.equal(speedClearTimers, 1, 'standalone SourceSpeed.linkSignals must clear timer on external abort');
  const speedInf = standaloneSpeed.window.SourceSpeed.linkSignals(new AbortController().signal, Infinity);
  assert.equal(speedSetTimers, 1, 'standalone SourceSpeed.linkSignals must ignore Infinity timeout');
  assert.equal(speedInf.aborted, false);
  speedInf.cleanup();

  const standaloneSpeedFetch = createBaseSandbox({
    location: undefined,
    window: { ProxyAuth: { addAuthToProxyUrl: async u => u } },
    fetch: async () => new Response('#EXTM3U\n#EXTINF:6,\n/\\evil.host/proxy/https%3A%2F%2Fcdn.example%2Fa.ts\n', {
      status: 200,
      headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
    })
  });
  vm.runInContext(speedSrc, standaloneSpeedFetch);
  await assert.rejects(
    () => standaloneSpeedFetch.window.SourceSpeed.probeEpisodeUrl('https://cdn.example/bad.m3u8'),
    /evil\.host|媒体请求失败|播放列表|播放链接无效/
  );
  // Direct unit verification of standalone source-speed parseProxyUrl behavior via fetch fallback
  const badSpeedWs = createBaseSandbox({
    location: { origin: 'ws://tv.example' },
    window: { location: { origin: 'ws://tv.example' }, ProxyAuth: { addAuthToProxyUrl: async u => u } },
    fetch: async () => { throw new Error('must not be called for invalid protocol'); }
  });
  vm.runInContext(speedSrc, badSpeedWs);
  await assert.rejects(
    () => badSpeedWs.window.SourceSpeed.probeEpisodeUrl(`ws://tv.example/proxy/${encodeURIComponent('https://cdn.example/a.m3u8')}`),
    /播放链接无效/
  );
});

test('v1.9.9 removes closeVideoPlayer, /api/special dead route, and binds player chrome once per instance', async () => {
  const [playerHtml, playerSrc, configSrc, apiSrc] = await Promise.all([
    read('player.html'),
    read('js/player.js'),
    read('js/config.js'),
    read('js/api.js')
  ]);

  assert.doesNotMatch(playerHtml, /closeVideoPlayer/);
  assert.doesNotMatch(playerSrc, /closeVideoPlayer/);
  assert.doesNotMatch(apiSrc, /\/api\/special/);

  // Verify /api/special is no longer intercepted by js/api.js
  let passedThrough = 0;
  const passThroughFetch = async () => {
    passedThrough += 1;
    return new Response('not intercepted', { status: 404 });
  };
  const apiSandbox = createBaseSandbox({
    Request,
    Response,
    Headers,
    fetch: passThroughFetch,
    window: {
      location: { origin: 'https://tv.example' },
      fetch: passThroughFetch,
      isPasswordProtected: () => true,
      isPasswordVerified: () => false
    }
  });
  vm.runInContext(configSrc, apiSandbox);
  vm.runInContext(apiSrc, apiSandbox);
  const res = await apiSandbox.window.fetch('/api/special');
  assert.equal(res.status, 404);
  assert.equal(passedThrough, 1);

  // Verify initPlayer runs setupPlayerTopActions/setupPlayerSurfaceToggle/setupPlayerControlDensity once per instance
  const initSrc = extractFunction(playerSrc, 'initPlayer');
  const runPauseSrc = extractFunction(playerSrc, 'runProgrammaticPause');
  let counts = { top: 0, surface: 0, density: 0 };
  const artEvents = new Map();
  const deferredTimers = [];

  class FakeArtplayer {
    constructor() {
      this.video = {
        paused: true,
        currentTime: 0,
        duration: 100,
        readyState: 1,
        playbackRate: 1,
        addEventListener() {},
        removeEventListener() {}
      };
      this.template = { $player: { classList: { toggle() {} }, appendChild() {} } };
      this.controls = { show: true, update() {} };
      this.option = {};
      artEvents.clear();
    }
    on(name, fn) {
      const list = artEvents.get(name) || [];
      list.push(fn);
      artEvents.set(name, list);
    }
    destroy() {}
  }

  const sandbox = createBaseSandbox({
    Artplayer: FakeArtplayer,
    art: null,
    episodeSwitchToken: 0,
    initialAutoplayAttempted: false,
    userPaused: false,
    programmaticPauseDepth: 0,
    ignoreNextPauseEvent: false,
    playbackRestoreApplied: false,
    autoplayMutedNoticeCleanup: null,
    autoplayMutedNoticeShown: false,
    preferredRateApplied: false,
    episodeDrawer: null,
    nextEpisodeCard: null,
    shortcutHelp: null,
    playbackNotice: null,
    mobileFullscreenInteraction: null,
    playerSurfaceCleanup: null,
    playerControlDensityCleanup: null,
    loadingHintTimer: null,
    saveHistoryTimer: null,
    videoHasEnded: false,
    temporaryRateActive: false,
    skipState: { ready: false },
    currentVideoTitle: 'Demo',
    currentEpisodes: ['https://cdn.example/1.mp4'],
    buildHlsConfig: () => ({}),
    isM3u8StreamUrl: () => false,
    buildVideoControls: () => [],
    isMobilePlaybackDevice: () => false,
    destroyProgressPreview() {},
    resetEpisodePlaybackState() {},
    clearPlaybackTimers() {},
    destroyCurrentHls() {},
    cleanupCastAvailability() {},
    setupNativeFullscreenHandoff() {},
    setupAppScreenWake() {},
    setupWebFullscreenSetting() {},
    setupWebFullscreenRotation() {},
    setupPlayerOverlays() {},
    handlePlaybackProgress() {},
    saveCurrentProgress() {},
    updateRateControl() {},
    setupPlayerTopActions: () => { counts.top += 1; },
    setupPlayerSurfaceToggle: () => { counts.surface += 1; },
    setupPlayerControlDensity: () => { counts.density += 1; },
    updateHlsQualityControl() {},
    setupProgressPreview() {},
    maybeLockLandscapeOrientation() {},
    unlockLandscapeOrientation() {},
    restoreModalHome() {},
    loadDanmakuForCurrentEpisode() {},
    applyPreferredPlaybackRate() {},
    isPlayerFullscreenActive: () => false,
    restorePlaybackPosition() {},
    tryStartPlayback: () => Promise.resolve(true),
    setPlayerLoading() {},
    saveToHistory() {},
    startProgressSaveInterval() {},
    setupLongPressSpeedControl() {},
    armLoadingHintTimer() {},
    toggleEpisodeDrawer() {},
    enterNativeVideoFullscreen() {},
    setTimeout: fn => { deferredTimers.push(fn); return deferredTimers.length; },
    clearTimeout() {}
  });
  sandbox.window.createMobileFullscreenControls = () => ({ sync() {}, destroy() {} });
  vm.runInContext(`${runPauseSrc}\n\n${initSrc}`, sandbox);

  sandbox.initPlayer('https://cdn.example/1.mp4');
  // ready + deferred setTimeout(0) + repeated loadedmetadata -> each setup runs strictly once
  for (const fn of artEvents.get('ready') || []) fn();
  for (const fn of deferredTimers.splice(0)) fn();
  for (const fn of artEvents.get('video:loadedmetadata') || []) fn();
  for (const fn of artEvents.get('video:loadedmetadata') || []) fn();
  assert.deepEqual(counts, { top: 1, surface: 1, density: 1 });

  // Rebuilding player rebinds cleanly for the new instance
  sandbox.initPlayer('https://cdn.example/2.mp4');
  for (const fn of artEvents.get('ready') || []) fn();
  for (const fn of deferredTimers.splice(0)) fn();
  assert.deepEqual(counts, { top: 2, surface: 2, density: 2 });
});
