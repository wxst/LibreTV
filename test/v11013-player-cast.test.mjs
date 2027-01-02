import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

function extractFunction(source, name) {
  const markers = [`async function ${name}(`, `function ${name}(`];
  let start = -1;
  for (const marker of markers) {
    start = source.indexOf(marker);
    if (start !== -1) break;
  }
  assert.notEqual(start, -1, `Could not find ${name}`);
  let parenDepth = 0;
  let paramStart = source.indexOf('(', start);
  let paramEnd = -1;
  for (let i = paramStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '(') parenDepth++;
    else if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) { paramEnd = i; break; }
    }
  }
  assert.notEqual(paramEnd, -1, `Could not find params for ${name}`);
  const braceStart = source.indexOf('{', paramEnd);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${name}`);
}

function makeTimers() {
  let now = 1000;
  let nextId = 1;
  const tasks = new Map();
  return {
    get pendingCount() { return tasks.size; },
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      tasks.set(id, { at: now + Math.max(0, Number(delay) || 0), fn });
      return id;
    },
    clearTimeout(id) { tasks.delete(id); },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let pick = null;
        for (const [id, task] of tasks.entries()) {
          if (task.at <= target && (!pick || task.at < pick.task.at)) pick = { id, task };
        }
        if (!pick) break;
        tasks.delete(pick.id);
        now = pick.task.at;
        pick.task.fn();
      }
      now = target;
    }
  };
}

function makeMiniEl(tag = 'div', { id = '', classes = [], hidden = false, parentElement = null } = {}) {
  const listeners = new Map();
  const attrs = new Map();
  const classSet = new Set(classes);
  const children = [];
  const slots = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id,
    hidden,
    isConnected: true,
    nodeType: 1,
    parentElement,
    parentNode: parentElement,
    dataset: {},
    style: {},
    disabled: false,
    textContent: '',
    _innerHTML: '',
    offsetLeft: 20,
    offsetWidth: 100,
    children,
    _slots: slots,
    get innerHTML() { return el._innerHTML; },
    set innerHTML(val) { el._innerHTML = String(val); },
    classList: {
      add: (...names) => names.forEach(n => classSet.add(n)),
      remove: (...names) => names.forEach(n => classSet.delete(n)),
      toggle: (name, force) => {
        const next = force === undefined ? !classSet.has(name) : Boolean(force);
        if (next) classSet.add(name);
        else classSet.delete(name);
        return next;
      },
      contains: name => classSet.has(name)
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    appendChild(child) {
      child.parentElement = el;
      child.parentNode = el;
      children.push(child);
      return child;
    },
    after(sibling) {
      const parent = el.parentElement;
      if (parent) parent.appendChild(sibling);
    },
    remove() {
      el.isConnected = false;
      if (el.parentElement) {
        const idx = el.parentElement.children.indexOf(el);
        if (idx >= 0) el.parentElement.children.splice(idx, 1);
      }
    },
    replaceChildren(...next) {
      children.length = 0;
      next.forEach(c => el.appendChild(c));
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    closest(selector) {
      const parts = selector.split(',').map(s => s.trim());
      let cur = el;
      while (cur) {
        for (const p of parts) {
          if (p.startsWith('#') && cur.id === p.slice(1)) return cur;
          if (p.startsWith('.') && cur.classList?.contains(p.slice(1))) return cur;
          if (p.startsWith('[') && p.endsWith(']')) {
            const inner = p.slice(1, -1);
            const [k, v] = inner.split('=');
            const actual = cur.getAttribute?.(k);
            if (v ? actual === v.replace(/['"]/g, '') : actual !== null) return cur;
          }
        }
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(sel) { return slots.get(sel) || children.find(c => c.closest?.(sel) === c) || null; },
    querySelectorAll() { return []; },
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, once: Boolean(opts?.once) });
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type);
      if (!arr) return;
      listeners.set(type, arr.filter(item => item.fn !== fn));
    },
    listenerCount(type) { return (listeners.get(type) || []).length; },
    dispatch(type, event = {}) {
      const arr = [...(listeners.get(type) || [])];
      const evt = {
        type,
        target: el,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {},
        stopImmediatePropagation() {},
        ...event
      };
      for (const entry of arr) {
        if (entry.once) el.removeEventListener(type, entry.fn);
        entry.fn(evt);
      }
      return evt;
    },
    focus() { el._focused = true; if (el._ownerDoc) el._ownerDoc.activeElement = el; },
    click() { el.onclick?.({ target: el, preventDefault() {}, stopPropagation() {} }); }
  };
  return el;
}

// ---------------------------------------------------------------------------
// 1. P1 #4 & P1 #9: player.js + cast-receiver.js stopLoad on 401 & fade overlay
// ---------------------------------------------------------------------------
test('v1.10.13 P1 #4 & #9: player.js and cast-receiver.js stop HLS load on 401 and cast overlay fades on autoplay', async () => {
  const [playerSrc, castSrc, enhSrc] = await Promise.all([
    read('js/player.js'),
    read('js/cast-receiver.js'),
    read('js/player-enhancements.js')
  ]);

  // player.js HLS 401 calls hls.stopLoad?.()
  const player401Idx = playerSrc.indexOf('if (data?.response?.code === 401)');
  assert.ok(player401Idx > 0);
  const player401Block = playerSrc.slice(player401Idx, player401Idx + 360);
  assert.match(player401Block, /hls\.stopLoad\?\.\(\)/);

  // cast-receiver.js runtime check: 401 stops HLS + autoplay & muted fallback both fade after 3s
  const timers = makeTimers();
  const statusEl = makeMiniEl('div', { id: 'castStatus' });
  const titleEl = makeMiniEl('div', { id: 'castTitle' });
  const videoEl = makeMiniEl('video', { id: 'castVideo' });
  videoEl.paused = false;
  videoEl.ended = false;
  videoEl.readyState = 2;
  videoEl.duration = 120;
  videoEl.currentTime = 0;
  videoEl.muted = false;
  let playImpl = () => Promise.resolve();
  videoEl.play = () => playImpl();
  videoEl.load = () => {};

  let hlsInstance = null;
  class FakeHls {
    static isSupported() { return true; }
    static Events = { MANIFEST_PARSED: 'mp', ERROR: 'err', FRAG_LOADED: 'fl' };
    static ErrorTypes = { NETWORK_ERROR: 'net', MEDIA_ERROR: 'med' };
    constructor() {
      this._handlers = new Map();
      this.stopLoadCalls = 0;
      hlsInstance = this;
    }
    on(evt, fn) { this._handlers.set(evt, fn); }
    loadSource() {}
    attachMedia() {}
    stopLoad() { this.stopLoadCalls++; }
    destroy() {}
  }

  const sandbox = {
    console,
    URL,
    URLSearchParams,
    Hls: FakeHls,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    location: new URL('https://tv.example/cast.html?url=%2Fproxy%2Fhttps%253A%252F%252Fcdn.example%252Fa.m3u8&title=Demo'),
    document: {
      title: '',
      getElementById: id => ({ castStatus: statusEl, castTitle: titleEl, castVideo: videoEl }[id] || null),
      addEventListener() {}
    },
    window: {
      location: {
        origin: 'https://tv.example',
        search: '?url=%2Fproxy%2Fhttps%253A%252F%252Fcdn.example%252Fa.m3u8&title=Demo'
      },
      addEventListener() {}
    }
  };
  sandbox.window.document = sandbox.document;
  vm.createContext(sandbox);
  vm.runInContext(enhSrc, sandbox);
  vm.runInContext(castSrc, sandbox);

  sandbox.window.initCastReceiver();
  assert.ok(hlsInstance);

  // Direct autoplay: playing fires, then play().then() resolves; overlay must fade after 3s
  videoEl.dispatch('playing');
  hlsInstance._handlers.get('mp')();
  await new Promise(r => setImmediate(r));
  assert.equal(statusEl.classList.contains('is-faded'), false);
  timers.advance(3000);
  assert.equal(statusEl.classList.contains('is-faded'), true, 'cast overlay must fade after 3s on direct autoplay');

  // Muted fallback autoplay: first play rejects NotAllowedError, second resolves; must fade after 3s
  statusEl.classList.remove('is-faded');
  let attempt = 0;
  playImpl = () => {
    attempt++;
    if (attempt === 1) return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
    return Promise.resolve();
  };
  videoEl.dispatch('playing');
  hlsInstance._handlers.get('mp')();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  timers.advance(3000);
  assert.equal(videoEl.muted, true);
  assert.equal(statusEl.classList.contains('is-faded'), true, 'cast overlay must fade after 3s on muted fallback autoplay');

  // Same-origin 401 calls hls.stopLoad()
  hlsInstance._handlers.get('err')({}, {
    response: { code: 401 },
    context: { url: 'https://tv.example/proxy/https%3A%2F%2Fcdn.example%2Fa.m3u8' },
    fatal: true
  });
  assert.equal(hlsInstance.stopLoadCalls, 1);
  assert.match(statusEl.textContent, /登录验证/);
});

// ---------------------------------------------------------------------------
// 2. P1 #4 & P1 #10: quick-play.js resolveSwitchIndex, onError 401/year/retries, episodeResolve cleanup
// ---------------------------------------------------------------------------
test('v1.10.13 P1 #10 & #4: QuickPlay gates fast paths, aborts on 401, allows missing year, skips mismatch retry burn, clears episodeResolve', async () => {
  const [configSrc, qpSrc] = await Promise.all([read('js/config.js'), read('js/quick-play.js')]);

  function makeEnv({ search = '?quick=1&title=Film&year=2025&kind=movie', detailImpl, searchImpl }) {
    const statusNode = makeMiniEl('span');
    const panel = makeMiniEl('div', { id: 'quickPlayStatus', hidden: true });
    panel._slots.set('[data-quick-status]', statusNode);
    const choices = makeMiniEl('div', { id: 'quickPlayChoices', hidden: true });
    const modal = makeMiniEl('div', { id: 'modal', classes: ['hidden'] });
    const modalTitle = makeMiniEl('h2', { id: 'modalTitle' });
    const modalContent = makeMiniEl('div', { id: 'modalContent' });
    const errors = [];
    const loc = new URL(`https://tv.example/player.html${search}`);
    const localStorage = { _m: new Map(), getItem(k) { return this._m.get(k) ?? null; }, setItem(k, v) { this._m.set(k, String(v)); } };
    localStorage.setItem('selectedAPIs', JSON.stringify(['s1', 's2', 's3', 's4']));
    const sandbox = {
      console,
      URL,
      URLSearchParams,
      AbortController,
      setTimeout,
      clearTimeout,
      location: loc,
      history: { replaceState(_s, _t, u) { loc.href = String(u); } },
      localStorage,
      document: {
        createElement: tag => makeMiniEl(tag),
        getElementById: id => ({ quickPlayStatus: panel, quickPlayChoices: choices, modal, modalTitle, modalContent }[id] || null)
      },
      API_SITES: { s1: { name: 'S1' }, s2: { name: 'S2' }, s3: { name: 'S3' }, s4: { name: 'S4' } },
      DEFAULT_SELECTED_APIS: ['s1', 's2', 's3', 's4'],
      API_CONFIG: { search: { path: '?wd=' } },
      PROXY_URL: '/proxy/',
      getApiSearchContext: code => ({ apiBaseUrl: `https://${code}.example/api` }),
      getDetailApiParamsForSource: () => '&customApi=1',
      fetch: async url => searchImpl(url),
      showError: msg => errors.push(msg)
    };
    sandbox.window = sandbox;
    sandbox.fetchVodDetail = detailImpl;
    sandbox.QuickPlay = undefined;
    vm.createContext(sandbox);
    vm.runInContext(configSrc, sandbox);
    sandbox.API_SITES = { s1: { name: 'S1' }, s2: { name: 'S2' }, s3: { name: 'S3' }, s4: { name: 'S4' } };
    sandbox.DEFAULT_SELECTED_APIS = ['s1', 's2', 's3', 's4'];
    sandbox.PROXY_URL = '/proxy/';
    sandbox.getApiSearchContext = code => ({ apiBaseUrl: `https://${code}.example/api` });
    sandbox.getDetailApiParamsForSource = () => '&customApi=1';
    vm.runInContext(qpSrc, sandbox);
    return { qp: sandbox.window.QuickPlay, sandbox, statusNode, choices, modalContent, errors };
  }

  // 2a) resolveSwitchIndex must reject unplayable single-episode movie and unplayable name-matched slot
  const switchEnv = makeEnv({
    search: '?title=Demo&source=s1&id=1&kind=movie&index=0&episodeName=EP1',
    searchImpl: async () => ({ status: 200, ok: true, json: async () => ({ list: [] }) }),
    detailImpl: async () => ({ episodes: [] })
  });
  const unplayableMovieIdx = await switchEnv.qp.resolveSwitchIndex(
    { episodes: ['javascript:alert(1)'], episodeNames: ['正片'] },
    { source_code: 's2', vod_id: '2' },
    { currentEpisodeCount: 1 }
  );
  assert.equal(unplayableMovieIdx, -1, 'single-episode movie fast path must require playable URL');

  const unplayableNamedPromise = switchEnv.qp.resolveSwitchIndex(
    { episodes: ['https://cdn.example/ok.m3u8', ''], episodeNames: ['EP0', 'EP1'] },
    { source_code: 's2', vod_id: '2' },
    { currentEpisodeCount: 2 }
  );
  await new Promise(r => setImmediate(r));
  assert.equal(switchEnv.modalContent.children.length, 1, 'unplayable matched-name slot must fall through to manual picker instead of fast-returning');
  assert.equal(switchEnv.modalContent.children[0].textContent, 'EP0');
  switchEnv.qp.cancelChoice();
  assert.equal(await unplayableNamedPromise, -1, 'cancelled manual picker resolves -1');

  // 2b) onError breaks immediately on 401 without probing remaining candidates or showing generic error
  const detailCalls401 = [];
  const authEnv = makeEnv({
    search: '?quick=1&title=Film&year=2025&kind=tv&source=s1&id=1',
    searchImpl: async url => {
      const code = url.match(/https%3A%2F%2F(s\d)/)?.[1];
      if (!code || code === 's1') return { status: 200, ok: true, json: async () => ({ list: [] }) };
      return {
        status: 200,
        ok: true,
        json: async () => ({ list: [{ vod_id: '9', vod_name: 'Film', vod_year: '2025', type_name: '剧集' }] })
      };
    },
    detailImpl: async (source) => {
      detailCalls401.push(source);
      if (source === 's1') return { episodes: ['https://cdn.example/1.m3u8', 'https://cdn.example/2.m3u8'], episodeNames: ['第1集', '第2集'] };
      const err = new Error('unauthorized');
      err.status = 401;
      throw err;
    }
  });
  assert.equal(await authEnv.qp.prepare(), true);
  await new Promise(r => setImmediate(r));
  assert.equal(authEnv.qp.onError(), true);
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(detailCalls401, ['s1', 's2'], 'onError must stop immediately on 401');
  assert.equal(authEnv.errors.length, 0, '401 must not trigger generic showError');
  assert.match(authEnv.statusNode.textContent, /登录已过期/);

  // 2c) onError accepts missing info.year and does not burn retries on EPISODE_MISMATCH
  const callsMismatch = [];
  const mismatchEnv2 = makeEnv({
    search: '?quick=1&title=Show&year=2025&kind=tv&source=s1&id=1',
    searchImpl: async url => {
      const code = url.match(/https%3A%2F%2F(s\d)/)?.[1];
      if (!code || code === 's1') return { status: 200, ok: true, json: async () => ({ list: [] }) };
      // s2, s3 lack vod_year and return mismatched episodes; s4 lacks vod_year and matches 第2集!
      return {
        status: 200,
        ok: true,
        json: async () => ({ list: [{ vod_id: '9', vod_name: 'Show', vod_year: '', type_name: '剧集' }] })
      };
    },
    detailImpl: async (source) => {
      callsMismatch.push(source);
      if (source === 's1') return { episodes: ['https://cdn.example/1.m3u8', 'https://cdn.example/2.m3u8'], episodeNames: ['第1集', '第2集'] };
      if (source === 's2' || source === 's3') return { episodes: ['https://cdn.example/only9.m3u8'], episodeNames: ['第9集'] };
      return { episodes: ['https://cdn.example/s4-1.m3u8', 'https://cdn.example/s4-2.m3u8'], episodeNames: ['第1集', '第2集'] };
    }
  });
  mismatchEnv2.sandbox.localStorage.setItem('viewingHistory', JSON.stringify([
    { title: 'Show', sourceName: 's1', vod_id: '1', episodeIndex: 1, episodeName: '第2集', playbackPosition: 20, timestamp: 100 }
  ]));
  let picked2 = '';
  mismatchEnv2.qp.useSelection = sel => { picked2 = sel.item.source_code; };
  assert.equal(await mismatchEnv2.qp.prepare(), true);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(mismatchEnv2.qp.onError(), true);
  await new Promise(r => setTimeout(r, 40));
  assert.equal(picked2, 's4', 'missing-year candidate s4 must be tried after 2 EPISODE_MISMATCH skips without exhausting retries=2');

  // 2d) Source check: state.episodeResolve is cleared right upon resolving in both select() and manual()
  assert.match(qpSrc, /session\.episodeResolve = null;\s*session\.choosingEpisode = false;\s*\}\s*resolve\(value\)/);
  assert.match(qpSrc, /const resolve = state\.episodeResolve;\s*state\.episodeResolve = null;\s*state\.choosingEpisode = false;\s*resolve\(-1\)/);
});

// ---------------------------------------------------------------------------
// 3. P1 #11: retryInterruptedPlayback cleans up loadedmetadata listener & checks token/url/clamp
// ---------------------------------------------------------------------------
test('v1.10.13 P1 #11: retryInterruptedPlayback clears stacked listeners, verifies token/URL, and clamps position', async () => {
  const playerSrc = await read('js/player.js');
  const video = makeMiniEl('video');
  video.currentTime = 50;
  video.duration = 60;
  video.paused = false;
  video.load = () => {};

  const sandbox = {
    art: { video },
    currentHls: null,
    currentVideoUrl: 'https://cdn.example/ep1.mp4',
    episodeSwitchToken: 1,
    playbackRecoveryTimer: null,
    playbackRecovery: null,
    playbackNotice: { hide() {} },
    interruptedSeekCleanup: null,
    clearTimeout() {},
    tryStartPlayback() {}
  };
  vm.createContext(sandbox);
  vm.runInContext([
    extractFunction(playerSrc, 'clampPlaybackPosition'),
    extractFunction(playerSrc, 'clearInterruptedSeekListener'),
    extractFunction(playerSrc, 'retryInterruptedPlayback')
  ].join('\n'), sandbox);

  sandbox.retryInterruptedPlayback();
  sandbox.retryInterruptedPlayback();
  assert.equal(video.listenerCount('loadedmetadata'), 1, 'retrying twice must not stack loadedmetadata listeners');

  // Stale episodeSwitchToken must ignore seek
  sandbox.episodeSwitchToken = 2;
  video.currentTime = 0;
  video.dispatch('loadedmetadata');
  assert.equal(video.currentTime, 0);

  // Valid token + URL clamps position near end of duration (duration - 2)
  video.currentTime = 59.5;
  sandbox.retryInterruptedPlayback();
  video.dispatch('loadedmetadata');
  assert.equal(video.currentTime, 58, 'seek position must be clamped via clampPlaybackPosition');
  assert.equal(sandbox.interruptedSeekCleanup, null);

  // switchEpisodeSource & initPlayer guard and call clearInterruptedSeekListener
  assert.match(extractFunction(playerSrc, 'switchEpisodeSource'), /typeof clearInterruptedSeekListener === 'function'\) clearInterruptedSeekListener\(\)/);
  assert.match(extractFunction(playerSrc, 'initPlayer'), /typeof clearInterruptedSeekListener === 'function'\) clearInterruptedSeekListener\(\)/);
});

// ---------------------------------------------------------------------------
// 4. P1 #12 & P1 #13: keyup modal guard, stopArrowBoost on switch/init, pagehide keepScreenOn(false)
// ---------------------------------------------------------------------------
test('v1.10.13 P1 #12 & #13: ArrowRight keyup respects modal guard and preventDefault, pagehide releases screen wake', async () => {
  const playerSrc = await read('js/player.js');
  const modal = makeMiniEl('div', { id: 'modal' });
  const art = { currentTime: 10, duration: 100, playbackRate: 3 };
  let cleared = 0;
  const sandbox = {
    art,
    document: { querySelectorAll: () => [], getElementById: id => (id === 'modal' ? modal : null) },
    window: { PlayerEnhancements: { clampSeek: (c, d, dur) => Math.min(dur, c + d) } },
    arrowHoldTimer: 42,
    arrowBoostRate: null,
    temporaryRateActive: false,
    showShortcutHint() {},
    setTimeout: () => 1,
    clearTimeout() { cleared++; }
  };
  vm.createContext(sandbox);
  vm.runInContext([
    extractFunction(playerSrc, 'isTypingTarget'),
    extractFunction(playerSrc, 'hasVisiblePlayerModal'),
    extractFunction(playerSrc, 'stopArrowBoost'),
    extractFunction(playerSrc, 'handleKeyboardShortcutRelease')
  ].join('\n'), sandbox);

  // Modal visible: clears hold timer, does NOT seek, does NOT preventDefault
  const e1 = { key: 'ArrowRight', altKey: false, target: {}, prevented: false, preventDefault() { this.prevented = true; } };
  sandbox.handleKeyboardShortcutRelease(e1);
  assert.equal(art.currentTime, 10);
  assert.equal(sandbox.arrowHoldTimer, null);
  assert.equal(e1.prevented, false);

  // Modal visible while boost active: still restores rate, does NOT preventDefault
  sandbox.arrowBoostRate = 1.25;
  const e2 = { key: 'ArrowRight', altKey: false, target: {}, prevented: false, preventDefault() { this.prevented = true; } };
  sandbox.handleKeyboardShortcutRelease(e2);
  assert.equal(art.playbackRate, 1.25);
  assert.equal(sandbox.arrowBoostRate, null);
  assert.equal(e2.prevented, false);

  // No modal, no timer, no boost: does NOT preventDefault
  modal.classList.add('hidden');
  const e3 = { key: 'ArrowRight', altKey: false, target: {}, prevented: false, preventDefault() { this.prevented = true; } };
  sandbox.handleKeyboardShortcutRelease(e3);
  assert.equal(e3.prevented, false);

  // playEpisode & initPlayer invoke stopArrowBoost cleanly
  assert.match(extractFunction(playerSrc, 'playEpisode'), /typeof stopArrowBoost === 'function'\) stopArrowBoost\(\)/);
  assert.match(extractFunction(playerSrc, 'initPlayer'), /typeof stopArrowBoost === 'function'\) stopArrowBoost\(\)/);

  // pagehide releases Android keepScreenOn
  assert.match(playerSrc, /window\.addEventListener\('pagehide',[\s\S]*?window\.LibreTVCast\?\.keepScreenOn\?\.\(false\)/);
});

// ---------------------------------------------------------------------------
// 5. P2 #16: danmaku-panel focus restore, app-cast focus & AppCast.closePanel,
//    restoreSound modal guard, download menu cleanup, real download extension
// ---------------------------------------------------------------------------
test('v1.10.13 P2 #16: focus restoration in danmaku-panel/app-cast, download menu timer/Escape, and direct extension preservation', async () => {
  const [dmPanelSrc, appCastSrc, playerSrc, dlSrc] = await Promise.all([
    read('js/danmaku-panel.js'),
    read('js/app-cast.js'),
    read('js/player.js'),
    read('js/player-download.js')
  ]);

  // 5a) danmaku-panel restores previousFocus on close
  const host = makeMiniEl('div');
  const triggerBtn = makeMiniEl('button');
  const dmSlider = makeMiniEl('div', { classes: ['dm-slider'] });
  const dmDoc = {
    body: makeMiniEl('body'),
    activeElement: triggerBtn,
    createElement: tag => {
      const el = makeMiniEl(tag);
      el._ownerDoc = dmDoc;
      el._slots.set('.dm-slider', dmSlider);
      el._slots.set('[data-act="visible"]', makeMiniEl('button'));
      el._slots.set('[data-act="colorful"]', makeMiniEl('button'));
      el._slots.set('.dm-status', makeMiniEl('p'));
      el._slots.set('.dm-autofix', makeMiniEl('p'));
      return el;
    }
  };
  triggerBtn._ownerDoc = dmDoc;
  dmSlider._ownerDoc = dmDoc;
  const dmSandbox = {
    window: {},
    document: dmDoc,
    localStorage: { getItem: () => null, setItem() {} }
  };
  vm.createContext(dmSandbox);
  vm.runInContext(dmPanelSrc, dmSandbox);
  const panelApi = dmSandbox.window.DanmakuPanel.create({
    host,
    getState: () => ({ visible: true, density: 'normal' })
  });
  panelApi.open();
  assert.equal(dmDoc.activeElement, dmSlider);
  panelApi.close();
  assert.equal(dmDoc.activeElement, triggerBtn, 'danmaku panel must restore focus to trigger');

  // 5b) app-cast preserves focus when renderPanel rebuilds list or disables retry, exposes window.AppCast.closePanel
  const statusSlot = makeMiniEl('p');
  const listSlot = makeMiniEl('div');
  const retrySlot = makeMiniEl('button');
  const closeSlot = makeMiniEl('button');
  const body = makeMiniEl('body');
  const castDoc = {
    body,
    activeElement: null,
    getElementById: () => null,
    createElement: tag => {
      const el = makeMiniEl(tag);
      el._ownerDoc = castDoc;
      el._slots.set('.cast-panel-status', statusSlot);
      el._slots.set('.cast-panel-list', listSlot);
      el._slots.set('.cast-panel-retry', retrySlot);
      el._slots.set('.cast-panel-close', closeSlot);
      return el;
    }
  };
  statusSlot._ownerDoc = castDoc;
  listSlot._ownerDoc = castDoc;
  retrySlot._ownerDoc = castDoc;
  closeSlot._ownerDoc = castDoc;
  const castSandbox = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    document: castDoc,
    window: {
      location: { origin: 'https://tv.example', href: 'https://tv.example/player.html' },
      isPasswordProtected: () => false,
      LibreTVApp: { discover() {}, control() {} }
    }
  };
  castSandbox.window.window = castSandbox.window;
  vm.createContext(castSandbox);
  vm.runInContext(appCastSrc, castSandbox);
  assert.equal(typeof castSandbox.window.AppCast?.closePanel, 'function');
  assert.equal(castSandbox.window.AppCast.closePanel, castSandbox.window.LibreTVCast.close);

  castSandbox.window.LibreTVCast.open({ url: 'https://cdn.example/a.m3u8', title: 'T' });
  // Simulate focus on retry button when a new search disables it
  castDoc.activeElement = retrySlot;
  castSandbox.window.LibreTVCast.onDevices({ devices: [] });
  retrySlot.disabled = false;
  // Click retry (triggers discover -> state.searching=true -> retrySlot.disabled=true)
  const panelRoot = body.children[0];
  panelRoot.dispatch('click', { target: { closest: sel => (sel === '.cast-panel-retry' ? retrySlot : null) } });
  assert.equal(castDoc.activeElement, closeSlot, 'disabling focused retry button must move focus to close button');

  // 5c) restoreSound skips when modal / cast backdrop / danmaku panel is visible
  const showMutedSrc = extractFunction(playerSrc, 'showAutoplayMutedNotice');
  assert.match(showMutedSrc, /hasVisiblePlayerModal\(\{ includeDanmaku: true \}\)/);
  assert.match(showMutedSrc, /\.cast-panel-backdrop,\s*\.danmaku-panel/);

  // 5d) download menu cancels timer on close & handles Escape with focus restore
  const timers = makeTimers();
  const docListeners = new Map();
  const parent = makeMiniEl('div');
  const dlBtn = makeMiniEl('button', { id: 'downloadVideoButton', parentElement: parent });
  parent.appendChild(dlBtn);
  let activeMenu = null;
  const dlMenuDoc = {
    activeElement: dlBtn,
    getElementById: id => (id === 'downloadMenu' ? activeMenu : id === 'downloadVideoButton' ? dlBtn : null),
    createElement: tag => {
      const el = makeMiniEl(tag);
      const firstBtn = makeMiniEl('button');
      el._slots.set('[role="menuitem"]', firstBtn);
      const origAppend = el.appendChild;
      el.appendChild = child => {
        if (tag === 'div' && child.tagName === 'BUTTON' && el.children.length === 0) el._slots.set('[role="menuitem"]', child);
        return origAppend(child);
      };
      el.remove = () => { if (activeMenu === el) activeMenu = null; el.isConnected = false; };
      return el;
    },
    addEventListener(t, fn) { docListeners.set(t, fn); },
    removeEventListener(t, fn) { if (docListeners.get(t) === fn) docListeners.delete(t); }
  };
  dlBtn.after = el => { activeMenu = el; parent.appendChild(el); };
  const dlMenuSandbox = {
    document: dlMenuDoc,
    window: { PlayerDownload: { running: false, start() {} } },
    currentVideoUrl: 'https://cdn.example/movie.mkv',
    adFilteringEnabled: true,
    isM3u8StreamUrl: () => false,
    downloadFileName: () => 'Movie',
    downloadMenuBindTimer: null,
    downloadMenuPreviousFocus: null,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout
  };
  vm.createContext(dlMenuSandbox);
  vm.runInContext([
    extractFunction(playerSrc, 'closeDownloadMenu'),
    extractFunction(playerSrc, 'closeDownloadMenuOnOutsideClick'),
    extractFunction(playerSrc, 'closeDownloadMenuOnKeyDown'),
    extractFunction(playerSrc, 'toggleDownloadMenu')
  ].join('\n'), dlMenuSandbox);

  dlMenuSandbox.toggleDownloadMenu(dlBtn);
  assert.ok(activeMenu);
  assert.equal(activeMenu.children[0].textContent, '下载本集');
  assert.equal(timers.pendingCount, 1);
  // Immediately close before setTimeout fires: timer must be canceled and click listener never leaked
  dlMenuSandbox.closeDownloadMenu();
  assert.equal(timers.pendingCount, 0);
  timers.advance(10);
  assert.equal(docListeners.has('click'), false);

  // Re-open and press Escape: closes and restores focus to dlBtn
  dlBtn._focused = false;
  dlMenuSandbox.toggleDownloadMenu(dlBtn);
  docListeners.get('keydown')({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(activeMenu, null);
  assert.equal(dlBtn._focused, true);

  // 5e) player-download keeps real non-MP4 extension (.mkv/.webm)
  const createdLinks = [];
  const dlBody = makeMiniEl('body');
  const origBodyAppend = dlBody.appendChild;
  dlBody.appendChild = el => {
    if (el.tagName === 'A') createdLinks.push(el);
    return origBodyAppend(el);
  };
  const dlDoc = {
    body: dlBody,
    getElementById: () => null,
    createElement: tag => {
      const el = makeMiniEl(tag);
      el.href = '';
      el.download = '';
      el.target = '';
      el.rel = '';
      const barEl = makeMiniEl('div');
      barEl.firstElementChild = makeMiniEl('span');
      el._slots.set('.download-panel-title', makeMiniEl('strong'));
      el._slots.set('.download-panel-close', makeMiniEl('button'));
      el._slots.set('.download-panel-bar', barEl);
      el._slots.set('.download-panel-bar span', barEl.firstElementChild);
      el._slots.set('.download-panel-text', makeMiniEl('p'));
      el._slots.set('.download-panel-actions', makeMiniEl('div'));
      return el;
    }
  };
  const dlSandbox = {
    console,
    URL,
    TextDecoder,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    document: dlDoc,
    window: {
      location: { origin: 'https://tv.example' },
      PlayerUrlUtils: {
        isM3u8Url: () => false,
        parseProxyUrl: () => null
      },
      showToast() {},
      addEventListener() {},
      removeEventListener() {}
    }
  };
  dlSandbox.window.document = dlDoc;
  vm.createContext(dlSandbox);
  vm.runInContext(dlSrc, dlSandbox);
  dlSandbox.window.PlayerDownload.start({ url: 'https://cdn.example/clip.mkv?sig=1', fileName: 'Demo' });
  await new Promise(r => setImmediate(r));
  assert.equal(createdLinks[0].download, 'Demo.mkv');
});

// ---------------------------------------------------------------------------
// 6. P2 #17: useSelection title fallback, native cast MIME, nested unwrap,
//    goBack safeReturnPageUrl, doubanPoster abort decoupling, CSS, danmaku loadQiyi
// ---------------------------------------------------------------------------
test('v1.10.13 P2 #17: player misc fixes, doubanPoster abort decoupling, player.css, danmaku loadQiyi & HTML script hygiene', async () => {
  const [playerSrc, recSrc, cssSrc, dmSrc, playerHtml, castHtml, watchHtml] = await Promise.all([
    read('js/player.js'),
    read('js/player-recommendations.js'),
    read('css/player.css'),
    read('js/danmaku.js'),
    read('player.html'),
    read('cast.html'),
    read('watch.html')
  ]);

  // 6a) QuickPlay.useSelection title fallback
  const useSelMatch = playerSrc.match(/window\.QuickPlay\.useSelection\s*=\s*\(\{\s*item,\s*detail,\s*index\s*\}\)\s*=>\s*\{[\s\S]*?\n\};/);
  assert.ok(useSelMatch);
  assert.match(useSelMatch[0], /currentVideoTitle\s*=\s*item\?\.vod_name\s*\|\|\s*currentVideoTitle\s*\|\|\s*'未知视频'/);

  // 6b) prepareVideoForNativeCast sets MIME by URL type and detectPresentationCastAvailability doesn't mutate video
  const sourceEl = makeMiniEl('source');
  const videoEl = makeMiniEl('video');
  videoEl.querySelector = sel => (sel === 'source[data-native-cast]' ? null : null);
  videoEl.appendChild = child => {
    videoEl.querySelector = sel => (sel === 'source[data-native-cast]' ? child : null);
    return child;
  };
  let createCount = 0;
  const castMimeSandbox = {
    art: { video: videoEl },
    currentVideoUrl: 'https://cdn.example/video.mp4',
    currentVideoTitle: 'Test',
    isM3u8StreamUrl: u => /\.m3u8/i.test(u),
    document: {
      title: 'T',
      createElement: () => { createCount++; return sourceEl; }
    },
    URL,
    PresentationRequest: class { static async getAvailability() { return false; } },
    window: { location: { href: 'https://tv.example/player.html' }, PlayerUrlUtils: { parseProxyUrl: () => null } }
  };
  vm.createContext(castMimeSandbox);
  vm.runInContext([
    extractFunction(playerSrc, 'getNativeCastVideoUrl'),
    extractFunction(playerSrc, 'resolveNativeCastMime'),
    extractFunction(playerSrc, 'prepareVideoForNativeCast'),
    extractFunction(playerSrc, 'buildPresentationCastUrl'),
    extractFunction(playerSrc, 'normalizeCastAvailability'),
    extractFunction(playerSrc, 'detectPresentationCastAvailability')
  ].join('\n'), castMimeSandbox);

  await castMimeSandbox.detectPresentationCastAvailability(videoEl);
  assert.equal(createCount, 0, 'detectPresentationCastAvailability must not mutate <video>');
  castMimeSandbox.prepareVideoForNativeCast(videoEl, 'https://cdn.example/video.mp4');
  assert.equal(sourceEl.type, 'video/mp4');
  castMimeSandbox.prepareVideoForNativeCast(videoEl, 'https://cdn.example/live.m3u8');
  assert.equal(sourceEl.type, 'application/x-mpegURL');
  castMimeSandbox.prepareVideoForNativeCast(videoEl, 'https://cdn.example/stream?id=7');
  assert.equal(sourceEl.getAttribute('type'), null);
  assert.match(extractFunction(playerSrc, 'switchEpisodeSource'), /prepareVideoForNativeCast\(video, url\)/);

  // 6c) nested player.html unwrap sets url param & goBack uses safeReturnPageUrl
  assert.match(playerSrc, /url\.searchParams\.set\('url', nestedVideoUrl\)/);
  assert.match(extractFunction(playerSrc, 'goBack'), /const safeReturnUrl = safeReturnPageUrl\(returnUrl\)/);

  // 6d) doubanPoster decouples coalesced fetch from caller A's AbortSignal (and aborts only when all callers abort)
  let fetchCount = 0;
  let capturedSignal = null;
  let resolveFetch = null;
  const recSandbox = {
    console,
    URL,
    AbortController,
    POSTER_CACHE_LIMIT: 300,
    posterRequests: new Map(),
    posterQueue: [],
    postersInFlight: 0,
    text: v => String(v ?? '').trim(),
    readPosterCache: () => ({}),
    writePosterCache() {},
    API_CONFIG: { search: { headers: {} } },
    window: {
      fetchVodApiJson: async (_url, _headers, sig) => {
        fetchCount++;
        capturedSignal = sig;
        return new Promise((res, rej) => {
          resolveFetch = res;
          sig?.addEventListener?.('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        });
      }
    }
  };
  vm.createContext(recSandbox);
  vm.runInContext([
    extractFunction(recSrc, 'runPosterQueue'),
    extractFunction(recSrc, 'doubanPoster')
  ].join('\n'), recSandbox);

  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const p1 = recSandbox.doubanPoster(999, 'movie', ac1.signal);
  const p2 = recSandbox.doubanPoster(999, 'movie', ac2.signal);
  await new Promise(r => setImmediate(r));
  assert.equal(fetchCount, 1);
  ac1.abort();
  assert.equal(await p1, '');
  assert.equal(capturedSignal.aborted, false, 'aborting caller 1 must not abort coalesced fetch for caller 2');
  resolveFetch({ pic: { large: 'https://img.example/poster.jpg' } });
  assert.equal(await p2, 'https://img.example/poster.jpg');

  // When ALL callers abort, the shared controller aborts immediately
  let capturedSignal2 = null;
  recSandbox.window.fetchVodApiJson = async (_url, _headers, sig) => {
    capturedSignal2 = sig;
    return new Promise((_res, rej) => {
      sig?.addEventListener?.('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });
  };
  const ac3 = new AbortController();
  const ac4 = new AbortController();
  const p3 = recSandbox.doubanPoster(1000, 'movie', ac3.signal);
  const p4 = recSandbox.doubanPoster(1000, 'movie', ac4.signal);
  await new Promise(r => setImmediate(r));
  ac3.abort();
  assert.equal(capturedSignal2.aborted, false);
  ac4.abort();
  assert.equal(capturedSignal2.aborted, true);
  assert.equal(await p3, '');
  assert.equal(await p4, '');

  // 6e) css/player.css fixes doubled padding-top and carries .speed-indicator
  const bodyHtmlBlock = cssSrc.match(/body,\s*html\s*\{[^}]*\}/)?.[0] || '';
  assert.doesNotMatch(bodyHtmlBlock, /padding-top/, 'body, html must not apply padding-top to both html and body');
  assert.match(cssSrc, /\nbody\s*\{\s*padding-top:\s*37px;\s*\}/);
  assert.match(cssSrc, /\.speed-indicator\s*\{/);

  // 6f) danmaku.js loadQiyi guards !response.ok
  const qiyiStart = dmSrc.indexOf('async function loadQiyi(');
  const qiyiEnd = dmSrc.indexOf('\n    function mgtvMinuteWindow(', qiyiStart);
  assert.ok(qiyiStart > 0 && qiyiEnd > qiyiStart);
  const qiyiBody = dmSrc.slice(qiyiStart, qiyiEnd);
  assert.match(qiyiBody, /if\s*\(!response\.ok\)\s*return\s*\[\]/);

  // 6g) zero top-level lexical redeclarations across HTML script sets
  for (const [htmlName, html] of [['player.html', playerHtml], ['cast.html', castHtml], ['watch.html', watchHtml]]) {
    const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)]
      .map(m => m[1].split('?')[0].replace(/^\//, ''))
      .filter(p => p.startsWith('js/'));
    const seen = new Map();
    for (const rel of scripts) {
      const src = await read(rel);
      const topDecls = [...src.matchAll(/^(?:const|let|class)\s+([A-Za-z_$][\w$]*)/gm)].map(m => m[1]);
      for (const name of topDecls) {
        assert.ok(!seen.has(name), `${htmlName}: top-level lexical redeclaration of ${name} in ${rel} (already in ${seen.get(name)})`);
        seen.set(name, rel);
      }
    }
  }
});
