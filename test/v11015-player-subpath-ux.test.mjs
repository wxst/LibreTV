import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const read = rel => fs.readFile(path.join(root, rel), 'utf8');

function extractFunction(source, name) {
  const signature = `function ${name}(`;
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `Could not find ${signature}`);
  const fnStart = source.slice(Math.max(0, start - 6), start) === 'async ' ? start - 6 : start;
  let parenDepth = 0;
  let braceStart = -1;
  for (let i = source.indexOf('(', start); i < source.length; i++) {
    if (source[i] === '(') parenDepth++;
    else if (source[i] === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        braceStart = source.indexOf('{', i + 1);
        break;
      }
    }
  }
  assert.ok(braceStart >= 0, `Could not find body for ${name}`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(fnStart, i + 1);
    }
  }
  throw new Error(`Unclosed function ${name}`);
}

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() { return map.size; },
    key: i => Array.from(map.keys())[i] ?? null,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); }
  };
}

function makeMiniEl(tag = 'div', { classes = [], attrs = {} } = {}) {
  const listeners = new Map();
  const classSet = new Set(classes);
  const attrMap = new Map(Object.entries(attrs));
  const slots = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    children: [],
    parentElement: null,
    hidden: false,
    disabled: false,
    value: '0',
    textContent: '',
    isConnected: true,
    dataset: {},
    style: { filter: '', width: '', setProperty() {} },
    _innerHTML: '',
    _slots: slots,
    classList: {
      add: (...cs) => cs.forEach(c => classSet.add(c)),
      remove: (...cs) => cs.forEach(c => classSet.delete(c)),
      contains: c => classSet.has(c),
      toggle: (c, force) => {
        const next = force === undefined ? !classSet.has(c) : Boolean(force);
        if (next) classSet.add(c); else classSet.delete(c);
        return next;
      }
    },
    setAttribute: (k, v) => attrMap.set(k, String(v)),
    getAttribute: k => (attrMap.has(k) ? attrMap.get(k) : null),
    appendChild(child) {
      if (child) {
        child.parentElement = el;
        el.children.push(child);
      }
      return child;
    },
    append(...nodes) { nodes.forEach(n => el.appendChild(n)); },
    remove() { el.isConnected = false; },
    querySelector(sel) {
      if (slots.has(sel)) return slots.get(sel);
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        for (const c of el.children) {
          if (c.classList?.contains(cls)) return c;
          const nested = c.querySelector?.(sel);
          if (nested) return nested;
        }
      }
      return null;
    },
    querySelectorAll() { return []; },
    closest(sel) {
      let cur = el;
      while (cur) {
        if (sel.split(',').some(part => {
          const t = part.trim();
          if (t.startsWith('.')) return cur.classList?.contains(t.slice(1));
          return t.toUpperCase() === cur.tagName;
        })) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners.has(type)) return;
      listeners.set(type, listeners.get(type).filter(item => item !== fn));
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    },
    dispatch(type, extra = {}) {
      const event = {
        type,
        target: el,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
        stopImmediatePropagation() { this.propagationStopped = true; },
        ...extra
      };
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
      return event;
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 180 })
  };
  return el;
}

// ---------------------------------------------------------------------------
// 1. P2 #3: Subpath navigation in watch.js, player.js, quick-play.js, player.html
// ---------------------------------------------------------------------------
test('v1.10.15 P2-3: watch.js, player.js, quick-play.js, and player.html preserve subpath deploys and root parity', async () => {
  const [watchSrc, playerSrc, qpSrc, playerHtml] = await Promise.all([
    read('js/watch.js'),
    read('js/player.js'),
    read('js/quick-play.js'),
    read('player.html')
  ]);

  assert.match(playerHtml, /<a href="\.\/" onclick="QuickPlay\.stop\(\)">返回首页<\/a>/);
  assert.doesNotMatch(playerHtml, /window\.location\.href\s*=\s*'\/'/);
  assert.match(playerHtml, /SourceUtils\.resolveAppPath/);

  // watch.js subpath /libretv/watch/ with external returnUrl falls back to /libretv/
  const runWatch = (href, query = '', referrer = '', resolveAppPath = null) => {
    let replaced = '';
    const win = {
      location: {
        origin: 'https://tv.example',
        href,
        search: query,
        replace(url) { replaced = url; }
      }
    };
    if (resolveAppPath) win.SourceUtils = { resolveAppPath };
    vm.runInNewContext(watchSrc, {
      URL,
      URLSearchParams,
      window: win,
      document: {
        referrer,
        readyState: 'complete',
        querySelector: () => ({ content: '' }),
        getElementById: () => null
      },
      localStorage: makeStorage()
    });
    return new URL(replaced);
  };

  const subExternal = runWatch(
    'https://tv.example/libretv/watch/?title=Demo&returnUrl=https%3A%2F%2Fevil.example%2Fx',
    '?title=Demo&returnUrl=https%3A%2F%2Fevil.example%2Fx'
  );
  assert.equal(subExternal.pathname, '/libretv/player.html');
  assert.equal(subExternal.searchParams.get('returnUrl'), '/libretv/');

  const rootNoRef = runWatch('https://tv.example/watch/?id=1', '?id=1');
  assert.equal(rootNoRef.pathname, '/player.html');
  assert.equal(rootNoRef.searchParams.get('returnUrl'), 'https://tv.example/');

  // player.js resolvePlayerAppPath / submitPlayerSearch / goBack
  const playerNavHelpers = [
    extractFunction(playerSrc, 'resolvePlayerAppPath'),
    extractFunction(playerSrc, 'submitPlayerSearch'),
    extractFunction(playerSrc, 'sameOriginUrl'),
    extractFunction(playerSrc, 'safeReturnPageUrl'),
    extractFunction(playerSrc, 'goBack')
  ].join('\n');

  const navSub = {
    URL,
    URLSearchParams,
    window: {
      location: {
        origin: 'https://tv.example',
        href: 'https://tv.example/libretv/player.html?id=1',
        search: '?id=1'
      },
      SourceUtils: { resolveAppPath: rel => `/libretv/${String(rel || '').replace(/^\/+/, '')}` },
      history: { back() {} }
    },
    document: {
      referrer: '',
      getElementById: () => ({ value: '流浪地球', focus() {} })
    },
    localStorage: makeStorage()
  };
  navSub.location = navSub.window.location;
  vm.createContext(navSub);
  vm.runInContext(playerNavHelpers, navSub);

  navSub.submitPlayerSearch({ preventDefault() {} });
  assert.equal(navSub.window.location.href, '/libretv/?s=%E6%B5%81%E6%B5%AA%E5%9C%B0%E7%90%83');
  navSub.goBack({ preventDefault() {} });
  assert.equal(navSub.window.location.href, '/libretv/');

  // Root fallback parity when SourceUtils.resolveAppPath is absent
  const navRoot = {
    URL,
    URLSearchParams,
    window: {
      location: {
        origin: 'https://tv.example',
        href: 'https://tv.example/player.html?id=1',
        search: '?id=1'
      },
      history: { back() {} }
    },
    document: {
      referrer: '',
      getElementById: () => ({ value: 'test', focus() {} })
    },
    localStorage: makeStorage()
  };
  navRoot.location = navRoot.window.location;
  vm.createContext(navRoot);
  vm.runInContext(playerNavHelpers, navRoot);
  navRoot.submitPlayerSearch({ preventDefault() {} });
  assert.equal(navRoot.window.location.href, '/?s=test');
  navRoot.goBack({ preventDefault() {} });
  assert.equal(navRoot.window.location.href, '/');

  // player.js switchToResource uses SourceUtils.resolveAppPath('player.html')
  let switchedUrl = '';
  const switchSandbox = {
    URL,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Number,
    localStorage: makeStorage(),
    currentVideoTitle: 'Demo',
    currentEpisodes: ['https://cdn.example/1.m3u8'],
    closeModal() {},
    showLoading() {},
    hideLoading() {},
    showToast() {},
    getCurrentPlaybackPosition: () => 42,
    saveCurrentProgress() {},
    getDetailApiParamsForSource: () => '&source=s1',
    safeReturnPageUrl: () => '',
    isSameOriginAuthUrl: () => true,
    location: {
      origin: 'https://tv.example',
      get href() { return switchedUrl || 'https://tv.example/libretv/player.html?id=1'; },
      set href(v) { switchedUrl = String(v); },
      search: '?id=1&kind=movie'
    },
    fetchVodDetail: async () => ({
      episodes: ['https://cdn.example/s2.m3u8'],
      episodeNames: ['正片'],
      videoInfo: { title: 'Demo' }
    }),
    EpisodeContext: { write() {} },
    QuickPlay: {
      resolveSwitchIndex: async () => 0,
      historyInfo: () => ({}),
      logic: { episodeKey: s => String(s || '') }
    },
    SourceUtils: { resolveAppPath: rel => `/libretv/${String(rel || '').replace(/^\/+/, '')}` }
  };
  switchSandbox.window = switchSandbox;
  vm.createContext(switchSandbox);
  vm.runInContext(extractFunction(playerSrc, 'switchToResource'), switchSandbox);
  await switchSandbox.switchToResource('s1', '99');
  assert.equal(new URL(switchedUrl).pathname, '/libretv/player.html');

  // quick-play.js open() uses SourceUtils.resolveAppPath('player.html')
  let assignedUrl = '';
  const qpSandbox = {
    URL,
    URLSearchParams,
    console,
    Map,
    Set,
    localStorage: makeStorage(),
    location: {
      origin: 'https://tv.example',
      href: 'https://tv.example/libretv/',
      assign(u) { assignedUrl = String(u); }
    },
    document: { getElementById: () => null }
  };
  qpSandbox.window = {
    SourceUtils: {
      isPlayableMediaUrl: () => true,
      resolveAppPath: rel => `/libretv/${String(rel || '').replace(/^\/+/, '')}`
    }
  };
  vm.runInNewContext(qpSrc, qpSandbox);
  qpSandbox.window.QuickPlay.open({ title: 'Demo', kind: 'movie', year: '2025' });
  assert.equal(new URL(assignedUrl).pathname, '/libretv/player.html');
});

// ---------------------------------------------------------------------------
// 2. UX #4: mobile-fullscreen seek input previews without hammering currentTime; change commits
// ---------------------------------------------------------------------------
test('v1.10.15 UX-4: mobile-fullscreen seek input previews label only, change commits currentTime, cancel resets seeking', async () => {
  const [enhSrc, fsSrc] = await Promise.all([
    read('js/player-enhancements.js'),
    read('js/mobile-fullscreen.js')
  ]);
  const playerEl = makeMiniEl('div');
  const titleEl = makeMiniEl('span', { classes: ['mobile-fullscreen-title'] });
  const episodesBtn = makeMiniEl('button', { classes: ['mobile-fullscreen-episodes'] });
  const playBtn = makeMiniEl('button', { classes: ['mobile-fullscreen-play'] });
  const seekEl = makeMiniEl('input', { classes: ['mobile-fullscreen-seek'] });
  const timeEl = makeMiniEl('span', { classes: ['mobile-fullscreen-time'] });
  const exitBtn = makeMiniEl('button', { classes: ['mobile-fullscreen-exit'] });
  const moreBtn = makeMiniEl('button', { classes: ['mobile-fullscreen-more'] });
  const labelEl = makeMiniEl('span', { classes: ['mobile-fullscreen-level-label'] });
  const fillEl = makeMiniEl('span', { classes: ['mobile-fullscreen-level-fill'] });

  const sandbox = {
    window: {},
    document: {
      title: 'Demo',
      createElement: tag => {
        const el = makeMiniEl(tag);
        Object.defineProperty(el, 'innerHTML', {
          get: () => el._innerHTML,
          set: val => {
            el._innerHTML = String(val);
            if (val.includes('mobile-fullscreen-seek')) {
              el._slots.set('.mobile-fullscreen-title', titleEl);
              el._slots.set('.mobile-fullscreen-episodes', episodesBtn);
              el._slots.set('.mobile-fullscreen-play', playBtn);
              el._slots.set('.mobile-fullscreen-seek', seekEl);
              el._slots.set('.mobile-fullscreen-time', timeEl);
              el._slots.set('.mobile-fullscreen-exit', exitBtn);
              el._slots.set('.mobile-fullscreen-more', moreBtn);
            }
            if (val.includes('mobile-fullscreen-level-label')) {
              el._slots.set('.mobile-fullscreen-level-label', labelEl);
              el._slots.set('.mobile-fullscreen-level-fill', fillEl);
            }
          }
        });
        return el;
      }
    },
    performance: { now: () => 0 },
    setTimeout: () => 1,
    clearTimeout() {}
  };
  vm.createContext(sandbox);
  vm.runInContext(enhSrc, sandbox);
  vm.runInContext(fsSrc, sandbox);

  let currentTime = 60;
  let writes = 0;
  const video = makeMiniEl('video');
  video.paused = false;
  video.duration = 4000;
  Object.defineProperty(video, 'currentTime', {
    get: () => currentTime,
    set: v => { writes++; currentTime = v; }
  });
  const art = { video, controls: { show: false }, setting: { show: false }, toggle() {} };
  const ctrl = sandbox.window.createMobileFullscreenControls(playerEl, art, {
    title: () => 'Long Movie',
    isFullscreen: () => true,
    isTouchDevice: () => true
  });
  ctrl.sync();

  // Dragging slider (input) updates preview label (including h:mm:ss) WITHOUT setting video.currentTime
  seekEl.value = '95'; // 3800s = 1:03:20
  seekEl.dispatch('input');
  assert.equal(writes, 0, 'input event must not seek video.currentTime');
  assert.equal(timeEl.textContent, '1:03:20 / 1:06:40');

  // timeupdate during drag must not snap slider OR preview time label back
  currentTime = 65;
  video.dispatch('timeupdate');
  assert.equal(seekEl.value, '95');
  assert.equal(timeEl.textContent, '1:03:20 / 1:06:40');

  // Releasing slider (change) commits video.currentTime
  seekEl.dispatch('change');
  assert.equal(writes, 1);
  assert.equal(currentTime, 3800);

  // touchcancel clears seeking state so timeupdate resumes syncing slider
  seekEl.value = '25';
  seekEl.dispatch('input');
  seekEl.dispatch('touchcancel');
  assert.equal(writes, 1, 'cancel must not commit seek');
  video.dispatch('timeupdate');
  assert.equal(seekEl.value, String(3800 / 4000 * 100));

  ctrl.destroy();
  assert.equal(seekEl.listenerCount('input'), 0);
  assert.equal(seekEl.listenerCount('change'), 0);
  assert.equal(seekEl.listenerCount('touchcancel'), 0);
  assert.equal(seekEl.listenerCount('pointercancel'), 0);
});

// ---------------------------------------------------------------------------
// 3. UX #7: video:ended clears ?position=, pagehide flushes saveToHistory,
//           copyLinks fallback, paused ArrowRight repeat, h:mm:ss formatTime,
//           download already-running toast
// ---------------------------------------------------------------------------
test('v1.10.15 UX-7: video:ended clears ?position=, pagehide flushes history, copyLinks fallback, paused ArrowRight repeat, h:mm:ss, download toast', async () => {
  const [playerSrc, enhSrc, dlSrc] = await Promise.all([
    read('js/player.js'),
    read('js/player-enhancements.js'),
    read('js/player-download.js')
  ]);

  // 3a) video:ended removes ?position= while preserving saveHistoryTimer & fullscreenWeb cleanup
  const endedMatch = playerSrc.match(/art\.on\('video:ended',[\s\S]*?\n    \}\);/);
  assert.ok(endedMatch);
  assert.match(endedMatch[0], /clearTimeout\(saveHistoryTimer\)/);
  assert.match(endedMatch[0], /art\.fullscreenWeb\s*=\s*false/);
  assert.match(endedMatch[0], /searchParams\.delete\('position'\)/);
  assert.match(endedMatch[0], /history\?\.replaceState\?\.\(\{\},\s*'',\s*currentUrl\.toString\(\)\)/);

  // 3b) flushPendingHistorySave clears pending saveHistoryTimer and saves history on pagehide/visibilitychange
  assert.match(playerSrc, /window\.addEventListener\('pagehide',\s*\(\)\s*=>\s*\{\s*saveCurrentProgress\(\);\s*flushPendingHistorySave\(\);/);
  assert.match(playerSrc, /document\.visibilityState === 'hidden'[\s\S]*?flushPendingHistorySave\(\)/);
  let historyCalls = 0;
  let clearedTimer = false;
  const flushSandbox = {
    saveHistoryTimer: 99,
    videoHasEnded: false,
    art: { video: { currentTime: 0.4 } },
    clearTimeout() { clearedTimer = true; },
    saveToHistory() { historyCalls++; }
  };
  vm.createContext(flushSandbox);
  vm.runInContext(extractFunction(playerSrc, 'flushPendingHistorySave'), flushSandbox);
  flushSandbox.flushPendingHistorySave();
  assert.equal(clearedTimer, true);
  assert.equal(flushSandbox.saveHistoryTimer, null);
  assert.equal(historyCalls, 1, 'pending saveHistoryTimer flushes even before 1s');

  // >= 1s playing without pending timer still flushes
  flushSandbox.art.video.currentTime = 2;
  flushSandbox.flushPendingHistorySave();
  assert.equal(historyCalls, 2);

  // After natural end, flush skips saveToHistory
  flushSandbox.videoHasEnded = true;
  flushSandbox.flushPendingHistorySave();
  assert.equal(historyCalls, 2);

  // 3c) copyLinks falls back to execCommand then window.prompt
  let prompted = null;
  let toasts = [];
  let execCopyOk = false;
  const copySandbox = {
    URLSearchParams,
    window: {
      location: { search: '?url=https%3A%2F%2Fcdn.example%2Fep1.m3u8' },
      prompt: (msg, val) => { prompted = [msg, val]; }
    },
    navigator: {
      clipboard: { writeText: async () => { throw new Error('blocked'); } }
    },
    document: {
      body: { appendChild() {} },
      createElement: () => ({ style: {}, setAttribute() {}, select() {}, remove() {} }),
      execCommand: () => execCopyOk
    },
    showToast: (msg, type) => toasts.push([msg, type])
  };
  vm.createContext(copySandbox);
  vm.runInContext(extractFunction(playerSrc, 'copyLinks'), copySandbox);
  copySandbox.copyLinks();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(prompted, ['复制下面的播放链接：', 'https://cdn.example/ep1.m3u8']);

  // Missing navigator.clipboard with working execCommand('copy')
  prompted = null;
  execCopyOk = true;
  copySandbox.navigator = {};
  copySandbox.copyLinks();
  assert.equal(prompted, null);
  assert.deepEqual(toasts[0], ['播放链接已复制', 'success']);

  // 3d) paused ArrowRight allows e.repeat to seek +5s repeatedly; playing ignores repeat
  const art = { currentTime: 10, duration: 100, playbackRate: 1, video: { paused: true }, toggle() {} };
  const keySandbox = {
    window: {
      PlayerEnhancements: {
        shortcutAction: e => (e.key === 'ArrowRight' ? { type: 'seek-forward-hold' } : null),
        clampSeek: (t, d, dur) => Math.max(0, Math.min(dur, t + d))
      }
    },
    document: { querySelectorAll: () => [], getElementById: () => null },
    art,
    arrowHoldTimer: null,
    arrowBoostRate: null,
    temporaryRateActive: false,
    showShortcutHint() {},
    setTimeout: () => 123,
    clearTimeout() {}
  };
  vm.createContext(keySandbox);
  vm.runInContext([
    extractFunction(playerSrc, 'isTypingTarget'),
    extractFunction(playerSrc, 'hasVisiblePlayerModal'),
    extractFunction(playerSrc, 'stopArrowBoost'),
    extractFunction(playerSrc, 'handleKeyboardShortcuts')
  ].join('\n'), keySandbox);

  keySandbox.handleKeyboardShortcuts({ key: 'ArrowRight', repeat: true, target: {}, preventDefault() {} });
  assert.equal(art.currentTime, 15, 'paused ArrowRight repeat seeks +5');
  keySandbox.handleKeyboardShortcuts({ key: 'ArrowRight', repeat: true, target: {}, preventDefault() {} });
  assert.equal(art.currentTime, 20);

  art.video.paused = false;
  keySandbox.handleKeyboardShortcuts({ key: 'ArrowRight', repeat: true, target: {}, preventDefault() {} });
  assert.equal(keySandbox.arrowHoldTimer, null, 'playing ArrowRight repeat must not start hold timer');

  // 3e) formatMediaTime / formatTime h:mm:ss
  const timeSandbox = { window: {} };
  vm.createContext(timeSandbox);
  vm.runInContext(enhSrc, timeSandbox);
  vm.runInContext(extractFunction(playerSrc, 'formatTime'), timeSandbox);
  assert.equal(timeSandbox.window.PlayerEnhancements.formatMediaTime(3912), '1:05:12');
  assert.equal(timeSandbox.window.PlayerEnhancements.formatMediaTime(65), '1:05');
  assert.equal(timeSandbox.window.PlayerEnhancements.formatMediaTime(3912, { padMinutes: true }), '1:05:12');
  assert.equal(timeSandbox.formatTime(3912), '1:05:12');
  assert.equal(timeSandbox.formatTime(65), '01:05');
  assert.equal(timeSandbox.formatTime(NaN), '00:00');
  assert.equal(timeSandbox.window.PlayerEnhancements.formatClock(3661), '1:01:01');

  // 3f) player-download.js start() shows toast when another job is already running
  const dlToasts = [];
  const panelEl = makeMiniEl('section');
  panelEl.hidden = true;
  const barFill = makeMiniEl('span');
  const barEl = makeMiniEl('div');
  barEl.firstElementChild = barFill;
  const actionBox = makeMiniEl('div');
  actionBox.replaceChildren = () => {};
  panelEl._slots.set('.download-panel-close', makeMiniEl('button'));
  panelEl._slots.set('.download-panel-title', makeMiniEl('strong'));
  panelEl._slots.set('.download-panel-bar', barEl);
  panelEl._slots.set('.download-panel-text', makeMiniEl('p'));
  panelEl._slots.set('.download-panel-actions', actionBox);
  const dlSandbox = {
    window: { showToast: (msg, type) => dlToasts.push([msg, type]), addEventListener() {}, removeEventListener() {} },
    document: { body: { appendChild() {} }, createElement: tag => (tag === 'section' ? panelEl : makeMiniEl(tag)) },
    URL,
    Date,
    Math,
    AbortController,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    fetch: () => new Promise(() => {}),
    localStorage: makeStorage()
  };
  dlSandbox.window.document = dlSandbox.document;
  vm.createContext(dlSandbox);
  vm.runInContext(enhSrc, dlSandbox);
  vm.runInContext(dlSrc, dlSandbox);
  // Trigger first job using a fake hanging fetch playlist (sets internal job != null)
  const firstStart = dlSandbox.window.PlayerDownload.start({ url: 'https://cdn.example/a.m3u8', fileName: 'A' });
  assert.equal(dlSandbox.window.PlayerDownload.running, true);
  dlSandbox.window.PlayerDownload.start({ url: 'https://cdn.example/b.m3u8', fileName: 'B' });
  assert.ok(dlToasts.some(([msg, type]) => /正在进行中/.test(msg) && type === 'info'));
  void firstStart;
});

// ---------------------------------------------------------------------------
// 4. UX #7 (danmaku.js): MGTV variety episode lookup paginates beyond page 1
// ---------------------------------------------------------------------------
test('v1.10.15 danmaku.js mgtvEpisodes paginates beyond page 1 up to 4 pages and deduplicates', async () => {
  const danmakuSrc = await read('js/danmaku.js');
  const requestedPages = [];
  const makePage = (startId, count, totalPage) => ({
    data: {
      total_page: totalPage,
      list: Array.from({ length: count }, (_, idx) => ({
        video_id: String(startId + idx),
        t1: `第${startId + idx}期`,
        t2: `第${startId + idx}期`,
        t3: '',
        clipName: '长青综艺',
        time: '60:00',
        isIntact: '1'
      }))
    }
  });
  const danmakuSandbox = {
    URL,
    URLSearchParams,
    Map,
    Set,
    AbortController,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: id => clearTimeout(id),
    console,
    API_CONFIG: { search: { headers: {} } },
    window: {
      fetchVodApiJson: async url => {
        if (url.includes('pcweb.api.mgtv.com/episode/list')) {
          const page = Number(new URL(url).searchParams.get('page'));
          requestedPages.push(page);
          if (page === 1) return makePage(1, 50, 5);
          if (page === 2) return makePage(50, 50, 5); // overlaps id 50 to verify dedupe
          if (page === 3) return makePage(99, 50, 5);
          if (page === 4) return makePage(148, 50, 5);
          return makePage(200, 10, 5);
        }
        if (url.includes('api.so.360kan.com')) {
          return {
            data: {
              longData: {
                rows: [{
                  titleTxt: '长青综艺',
                  cat_name: '综艺',
                  year: '2025',
                  playlinks: { imgo: [{ url: 'https://www.mgtv.com/b/1001/1.html' }] }
                }]
              }
            }
          };
        }
        if (url.includes('pcweb.api.mgtv.com/variety/showlist')) {
          return { data: { tab_m: [], list: [] } };
        }
        return null;
      }
    }
  };
  vm.createContext(danmakuSandbox);
  vm.runInContext(danmakuSrc, danmakuSandbox);
  const sources = await danmakuSandbox.window.Danmaku.logic.varietySources(
    { playlinks: { imgo: [{ url: 'https://www.mgtv.com/b/1001/1.html' }] } },
    '第155期',
    undefined,
    3600
  );
  assert.deepEqual(requestedPages, [1, 2, 3, 4], 'must paginate up to 4 pages');
  assert.equal(sources.length, 1);
  assert.equal(sources[0].site, 'imgo');
  assert.equal(sources[0].vid, '155');
});

// ---------------------------------------------------------------------------
// 5. Simplifications #2 & #5: shared selectors, SourceUtils.isElementVisible, deduped player.js helpers
// ---------------------------------------------------------------------------
test('v1.10.15 player modules reuse SourceUtils.isElementVisible and dedupe selectors/helpers', async () => {
  const [playerSrc, enhSrc, statsSrc, castSrc, fsSrc] = await Promise.all([
    read('js/player.js'),
    read('js/player-enhancements.js'),
    read('js/player-stats.js'),
    read('js/app-cast.js'),
    read('js/mobile-fullscreen.js')
  ]);

  assert.match(enhSrc, /window\.SourceUtils\?\.isElementVisible/);
  assert.match(statsSrc, /window\.SourceUtils\?\.isElementVisible/);
  assert.match(castSrc, /window\.SourceUtils\?\.isElementVisible/);
  assert.match(playerSrc, /window\.SourceUtils\?\.isElementVisible/);

  assert.doesNotMatch(playerSrc, /const resolveSourceName\s*=/);
  assert.match(playerSrc, /function findCurrentHistoryIndex\(/);
  assert.match(playerSrc, /function buildPlaybackRateControl\(/);
  assert.match(playerSrc, /window\.PlayerEnhancements\?\.formatMediaTime/);
  assert.match(statsSrc, /window\.PlayerEnhancements\?\.formatMediaTime/);
  assert.match(fsSrc, /window\.PlayerEnhancements\?\.formatMediaTime/);

  // Verify app-cast & player-stats invoke SourceUtils.isElementVisible when provided
  let visChecks = 0;
  const statsHost = makeMiniEl('div');
  const statsRows = makeMiniEl('dl', { classes: ['player-stats-rows'] });
  const target = makeMiniEl('button');
  target.focus = () => {};
  const statsSandbox = {
    window: { SourceUtils: { isElementVisible: () => { visChecks++; return true; } } },
    document: {
      activeElement: target,
      createElement: tag => {
        const el = makeMiniEl(tag);
        Object.defineProperty(el, 'innerHTML', {
          get: () => el._innerHTML,
          set: val => {
            el._innerHTML = String(val);
            if (val.includes('player-stats-rows')) el._slots.set('.player-stats-rows', statsRows);
          }
        });
        return el;
      }
    },
    setTimeout: () => 1,
    clearTimeout() {}
  };
  vm.createContext(statsSandbox);
  vm.runInContext(statsSrc, statsSandbox);
  const panel = statsSandbox.window.PlayerStats.createPanel(statsHost, {
    getVideo: () => null, getHls: () => null, getTracker: () => null, getInfo: () => ({})
  });
  panel.show();
  panel.hide();
  assert.ok(visChecks >= 1, 'player-stats.js must consult SourceUtils.isElementVisible');

  // Verify getSourceDisplayName accepts pre-read customApis list
  const srcHelperSandbox = {
    window: { API_SITES: { builtin: { name: '内置源' } } },
    readStoredList: () => { throw new Error('must not re-read localStorage when customApis provided'); }
  };
  vm.createContext(srcHelperSandbox);
  vm.runInContext(extractFunction(playerSrc, 'getSourceDisplayName'), srcHelperSandbox);
  assert.equal(srcHelperSandbox.getSourceDisplayName('custom_0', '', [{ name: '自定义A' }]), '自定义A');
  assert.equal(srcHelperSandbox.getSourceDisplayName('builtin', '', []), '内置源');

  // Verify findCurrentHistoryIndex matches by source+id and direct-link showIdentifier
  const histSandbox = {
    URLSearchParams,
    location: { search: '?source=s1&id=10' },
    currentVideoTitle: '剧A',
    currentEpisodes: ['https://cdn.example/1.m3u8'],
    currentVideoUrl: 'https://cdn.example/1.m3u8',
    currentEpisodeIndex: 1
  };
  vm.createContext(histSandbox);
  vm.runInContext(extractFunction(playerSrc, 'findCurrentHistoryIndex'), histSandbox);
  assert.equal(histSandbox.findCurrentHistoryIndex([
    { title: '剧A', sourceName: 's2', showIdentifier: 's2_10', episodeIndex: 1 },
    { title: '剧A', sourceName: 's1', showIdentifier: 's1_10', episodeIndex: 1 }
  ]), 1);
});

// ---------------------------------------------------------------------------
// 7. Subpath /proxy/ support in player-download, player-enhancements, app-cast
// ---------------------------------------------------------------------------
test('v1.10.15 subpath /proxy/ handling in player-download, player-enhancements, and app-cast', async () => {
  const [dlSrc, enhSrc, castSrc] = await Promise.all([
    read('js/player-download.js'),
    read('js/player-enhancements.js'),
    read('js/app-cast.js')
  ]);

  const subpathSourceUtils = {
    resolveAppPath: rel => `/libretv/${String(rel || '').replace(/^\/+/, '')}`,
    parseProxyUrl(raw) {
      const parsed = new URL(String(raw || ''), 'https://tv.example');
      if (parsed.origin !== 'https://tv.example') return null;
      const prefix = parsed.pathname.startsWith('/libretv/proxy/')
        ? '/libretv/proxy/'
        : (parsed.pathname.startsWith('/proxy/') ? '/proxy/' : '');
      if (!prefix) return null;
      const targetUrl = decodeURIComponent(parsed.pathname.slice(prefix.length));
      return { proxyUrl: parsed.href, targetUrl, search: parsed.search, hash: parsed.hash };
    },
    isSameOriginAuthUrl: () => true
  };

  // player-download.js resolveUrl preserves /libretv/proxy/ and never double-wraps
  const dlSandbox = {
    window: { SourceUtils: subpathSourceUtils },
    document: { body: { appendChild() {} }, createElement: () => makeMiniEl('div') },
    location: new URL('https://tv.example/libretv/player.html'),
    URL,
    Date,
    Math,
    AbortController,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    fetch: async () => ({ ok: true }),
    localStorage: makeStorage()
  };
  dlSandbox.window.location = dlSandbox.location;
  dlSandbox.window.document = dlSandbox.document;
  vm.createContext(dlSandbox);
  vm.runInContext(enhSrc, dlSandbox);
  vm.runInContext(dlSrc, dlSandbox);
  const proxiedPlaylist = 'https://tv.example/libretv/proxy/' + encodeURIComponent('https://cdn.example/vod/index.m3u8');
  assert.equal(
    dlSandbox.window.PlayerDownload.logic.resolveUrl('seg0.ts', proxiedPlaylist),
    'https://tv.example/libretv/proxy/' + encodeURIComponent('https://cdn.example/vod/seg0.ts')
  );
  const alreadyProxiedSeg = '/libretv/proxy/' + encodeURIComponent('https://cdn.example/vod/seg1.ts');
  assert.equal(
    dlSandbox.window.PlayerDownload.logic.resolveUrl(alreadyProxiedSeg, proxiedPlaylist),
    'https://tv.example' + alreadyProxiedSeg
  );

  // player-enhancements.js preloadTargets preserves /libretv/proxy/ and never double-wraps
  const enhTargets = dlSandbox.window.PlayerEnhancements.preloadTargets(
    `#EXTM3U\n#EXT-X-MAP:URI="${alreadyProxiedSeg}"\n#EXTINF:6,\nseg0.ts\n`,
    proxiedPlaylist
  );
  assert.deepEqual([...enhTargets.media], [
    'https://tv.example' + alreadyProxiedSeg,
    '/libretv/proxy/' + encodeURIComponent('https://cdn.example/vod/seg0.ts')
  ]);

  // app-cast.js isProtectedSameOriginProxyUrl detects /libretv/proxy/ and /proxy/
  const castSandbox = {
    URL,
    window: {
      location: { origin: 'https://tv.example', href: 'https://tv.example/libretv/player.html' },
      SourceUtils: subpathSourceUtils,
      isPasswordProtected: () => true
    }
  };
  vm.createContext(castSandbox);
  vm.runInContext([
    extractFunction(castSrc, 'absoluteUrl'),
    extractFunction(castSrc, 'isProtectedSameOriginProxyUrl')
  ].join('\n'), castSandbox);
  assert.equal(castSandbox.isProtectedSameOriginProxyUrl(alreadyProxiedSeg), true);
  assert.equal(castSandbox.isProtectedSameOriginProxyUrl('/proxy/https%3A%2F%2Fcdn.example%2Fa.m3u8'), true);
  assert.equal(castSandbox.isProtectedSameOriginProxyUrl('https://cdn.example/a.m3u8'), false);
});

// ---------------------------------------------------------------------------
// 8. Zero top-level lexical redeclarations across player.html, watch.html, cast.html
// ---------------------------------------------------------------------------
test('v1.10.15 player.html, watch.html, and cast.html have zero top-level lexical redeclarations', async () => {
  for (const page of ['player.html', 'watch.html', 'cast.html']) {
    const html = await read(page);
    const scriptSrcs = [...html.matchAll(/<script[^>]*\bsrc="([^"]+)"[^>]*>/g)]
      .map(m => m[1])
      .filter(src => !/^https?:/i.test(src) && !src.startsWith('libs/'));
    const sources = [];
    for (const src of scriptSrcs) {
      sources.push({ name: src, code: await read(src) });
    }
    const inlineMatches = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)];
    inlineMatches.forEach((m, idx) => sources.push({ name: `${page}#inline${idx}`, code: m[1] }));

    const ctx = vm.createContext({
      window: { __ENV__: {}, addEventListener() {}, location: { origin: 'https://tv.example', href: 'https://tv.example/player.html', search: '', replace() {} } },
      document: { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, readyState: 'loading' },
      location: { origin: 'https://tv.example', href: 'https://tv.example/player.html', search: '' },
      navigator: {},
      localStorage: makeStorage(),
      history: { replaceState() {} },
      console,
      URL,
      URLSearchParams,
      AbortController,
      Artplayer: function Artplayer() {},
      Hls: { isSupported: () => false },
      setTimeout: () => 0,
      clearTimeout() {},
      setInterval: () => 0,
      clearInterval() {}
    });
    // Validate syntax and absence of duplicate top-level const/let/class declarations
    const seen = new Map();
    for (const { name, code } of sources) {
      new vm.Script(code, { filename: name });
      const topDecl = code.matchAll(/^(?:const|let|class)\s+([A-Za-z_$][\w$]*)\b/gm);
      for (const match of topDecl) {
        const ident = match[1];
        assert.ok(!seen.has(ident), `${page}: duplicate top-level declaration '${ident}' in ${name} (already in ${seen.get(ident)})`);
        seen.set(ident, name);
      }
    }
    void ctx;
  }
});
