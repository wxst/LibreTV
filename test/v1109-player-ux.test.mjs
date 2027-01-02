import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function extractFunction(source, name) {
  const asyncMatch = source.indexOf(`async function ${name}(`);
  const syncMatch = source.indexOf(`function ${name}(`);
  const start = asyncMatch >= 0 && (syncMatch < 0 || asyncMatch < syncMatch) ? asyncMatch : syncMatch;
  assert.ok(start >= 0, `function ${name} must exist`);
  const paramsStart = source.indexOf('(', start);
  let pDepth = 0;
  let bodyStart = -1;
  for (let i = paramsStart; i < source.length; i++) {
    if (source[i] === '(') pDepth++;
    else if (source[i] === ')') {
      pDepth--;
      if (pDepth === 0) {
        bodyStart = source.indexOf('{', i + 1);
        break;
      }
    }
  }
  assert.ok(bodyStart >= 0, `body start for ${name} must exist`);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    get length() { return map.size; },
    key: index => [...map.keys()][index] ?? null,
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key)
  };
}

function makeMiniEl(tag = 'div', { id = '', classes = [], attrs = {}, dataset = {} } = {}) {
  const classSet = new Set(classes);
  const attrMap = new Map(Object.entries(attrs));
  const listeners = new Map();
  const children = [];
  const el = {
    tagName: String(tag).toUpperCase(),
    id,
    nodeType: 1,
    hidden: false,
    disabled: false,
    textContent: '',
    value: '',
    style: {},
    dataset: { ...dataset },
    parentElement: null,
    parentNode: null,
    children,
    isConnected: true,
    _innerHTML: '',
    _slots: new Map(),
    get innerHTML() { return el._innerHTML; },
    set innerHTML(val) {
      el._innerHTML = String(val);
      if (val.includes('resource-switch-grid')) {
        const grid = makeMiniEl('div', { classes: ['resource-switch-grid'] });
        const progress = makeMiniEl('p', { classes: ['resource-switch-progress'] });
        el._slots.set('.resource-switch-grid', grid);
        el._slots.set('.resource-switch-progress', progress);
      }
      if (val.includes('data-speed-badge')) {
        const main = makeMiniEl('div', { classes: ['resource-switch-row-main'] });
        const count = makeMiniEl('small');
        const meta = makeMiniEl('div', { classes: ['resource-switch-row-meta'] });
        const badge = makeMiniEl('span');
        main.appendChild(count);
        meta.appendChild(badge);
        el._slots.set('.resource-switch-row-main', main);
        el._slots.set('[data-episode-count]', count);
        el._slots.set('.resource-switch-row-meta', meta);
        el._slots.set('[data-speed-badge]', badge);
      }
    },
    get firstChild() { return children[0] || null; },
    get nextSibling() {
      if (!el.parentNode) return null;
      const idx = el.parentNode.children.indexOf(el);
      return idx >= 0 ? (el.parentNode.children[idx + 1] || null) : null;
    },
    classList: {
      add: (...names) => names.forEach(n => classSet.add(n)),
      remove: (...names) => names.forEach(n => classSet.delete(n)),
      contains: name => classSet.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !classSet.has(name) : Boolean(force);
        if (on) classSet.add(name);
        else classSet.delete(name);
        return on;
      }
    },
    get className() { return [...classSet].join(' '); },
    set className(val) {
      classSet.clear();
      String(val || '').split(/\s+/).filter(Boolean).forEach(n => classSet.add(n));
    },
    setAttribute: (k, v) => attrMap.set(k, String(v)),
    getAttribute: k => (attrMap.has(k) ? attrMap.get(k) : null),
    removeAttribute: k => attrMap.delete(k),
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode && child.parentNode !== el) child.remove?.();
      const idx = children.indexOf(child);
      if (idx >= 0) children.splice(idx, 1);
      child.parentNode = el;
      child.parentElement = el;
      children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      if (!child) return child;
      if (child.parentNode) {
        const oldIdx = child.parentNode.children.indexOf(child);
        if (oldIdx >= 0) child.parentNode.children.splice(oldIdx, 1);
      }
      child.parentNode = el;
      child.parentElement = el;
      const refIdx = ref ? children.indexOf(ref) : -1;
      if (refIdx >= 0) children.splice(refIdx, 0, child);
      else children.push(child);
      return child;
    },
    prepend(child) {
      return el.insertBefore(child, children[0] || null);
    },
    append(...nodes) {
      for (const n of nodes) el.appendChild(n);
    },
    replaceChildren(...nodes) {
      for (const c of children) { c.parentNode = null; c.parentElement = null; }
      children.length = 0;
      for (const n of nodes) el.appendChild(n);
    },
    remove() {
      if (el.parentNode) {
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
        el.parentElement = null;
      }
    },
    matches(selector) {
      return selector.split(',').map(s => s.trim()).some(part => {
        if (!part) return false;
        if (part.startsWith('.')) return classSet.has(part.slice(1));
        if (part.startsWith('#')) return el.id === part.slice(1);
        return el.tagName === part.toUpperCase();
      });
    },
    closest(selector) {
      let cur = el;
      while (cur) {
        if (cur.matches?.(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(selector) {
      if (el._slots.has(selector)) return el._slots.get(selector);
      for (const child of children) {
        if (child.matches?.(selector)) return child;
        const found = child.querySelector?.(selector);
        if (found) return found;
      }
      return null;
    },
    querySelectorAll(selector) {
      const results = [];
      for (const child of children) {
        if (child.matches?.(selector)) results.push(child);
        if (child.querySelectorAll) results.push(...child.querySelectorAll(selector));
      }
      return results;
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 200 }),
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, capture });
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(type, list.filter(entry => !(entry.fn === fn && entry.capture === capture)));
    },
    dispatch(type, init = {}, path = null) {
      const event = {
        type,
        target: el,
        defaultPrevented: false,
        propagationStopped: false,
        immediateStopped: false,
        preventDefault() { event.defaultPrevented = true; },
        stopPropagation() { event.propagationStopped = true; },
        stopImmediatePropagation() { event.immediateStopped = true; event.propagationStopped = true; },
        ...init
      };
      const chain = path || (() => {
        const list = [];
        let cur = el;
        while (cur) { list.push(cur); cur = cur.parentNode; }
        return list.reverse();
      })();
      for (const node of chain) {
        const list = node._getListeners?.(type) || [];
        for (const entry of [...list]) {
          if (!entry.capture) continue;
          entry.fn.call(node, event);
          if (event.immediateStopped) return event;
        }
        if (event.propagationStopped) return event;
      }
      for (const node of [...chain].reverse()) {
        const list = node._getListeners?.(type) || [];
        for (const entry of [...list]) {
          if (entry.capture) continue;
          entry.fn.call(node, event);
          if (event.immediateStopped) return event;
        }
        if (event.propagationStopped) return event;
      }
      return event;
    },
    _getListeners: type => listeners.get(type) || [],
    focus() {}
  };
  return el;
}

// ---------------------------------------------------------------------------
// 1. P1-8: Long-press 3x never gets stuck when mobile-fullscreen swallows touchend
// ---------------------------------------------------------------------------
test('v1.10.9 P1-8: long-press 3x recovers after fullscreen swipe and blocks swipe drift while active', async () => {
  const [mobileSrc, playerSrc] = await Promise.all([read('js/mobile-fullscreen.js'), read('js/player.js')]);
  const longPressSrc = extractFunction(playerSrc, 'setupLongPressSpeedControl');
  const timers = new Map();
  let timerSeq = 1;
  const winListeners = new Map();
  const winTarget = {
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push({ fn, capture });
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = winListeners.get(type);
      if (list) winListeners.set(type, list.filter(e => !(e.fn === fn && e.capture === capture)));
    },
    _getListeners: type => winListeners.get(type) || []
  };
  const playerEl = makeMiniEl('div', { id: 'player', classes: ['art-video-player'] });
  const surface = makeMiniEl('div', { classes: ['art-video-surface'] });
  playerEl.appendChild(surface);
  const video = makeMiniEl('video');
  video.paused = false;
  video.playbackRate = 1.25;
  video.currentTime = 20;
  video.duration = 120;
  video.volume = 0.8;
  video.muted = false;
  playerEl.appendChild(video);

  const artEvents = new Map();
  const art = {
    video,
    template: { $player: playerEl },
    controls: { show: false },
    setting: { show: false },
    isRotate: false,
    fullscreenWeb: true,
    on: (ev, fn) => artEvents.set(ev, fn)
  };
  const doc = {
    title: 'Demo',
    createElement: tag => {
      const node = makeMiniEl(tag);
      node._slots.set('.mobile-fullscreen-title', makeMiniEl('span'));
      node._slots.set('.mobile-fullscreen-episodes', makeMiniEl('button'));
      node._slots.set('.mobile-fullscreen-play', makeMiniEl('button'));
      node._slots.set('.mobile-fullscreen-seek', makeMiniEl('input'));
      node._slots.set('.mobile-fullscreen-time', makeMiniEl('span'));
      node._slots.set('.mobile-fullscreen-more', makeMiniEl('button'));
      node._slots.set('.mobile-fullscreen-exit', makeMiniEl('button'));
      node._slots.set('.mobile-fullscreen-level-label', makeMiniEl('span'));
      node._slots.set('.mobile-fullscreen-level-fill', makeMiniEl('span'));
      return node;
    },
    getElementById: id => (id === 'player' ? playerEl : null)
  };

  const sandbox = {
    window: {
      addEventListener: winTarget.addEventListener,
      removeEventListener: winTarget.removeEventListener
    },
    document: doc,
    performance: { now: () => 1000 },
    Math,
    Number,
    LONG_PRESS_EXCLUDED_SELECTOR: 'button, input, a',
    temporaryRateActive: false,
    isMobilePlaybackDevice: () => true,
    showShortcutHint() {},
    art,
    setTimeout(fn, delay) { const id = timerSeq++; timers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { timers.delete(id); }
  };
  vm.createContext(sandbox);
  vm.runInContext(mobileSrc, sandbox);
  vm.runInContext(longPressSrc, sandbox);

  const mobile = sandbox.window.createMobileFullscreenControls(playerEl, art, {
    title: () => 'Demo',
    isFullscreen: () => true,
    isTouchDevice: () => true,
    isLongPressActive: () => Boolean(playerEl.__longPressActive?.()),
    cancelLongPress: () => playerEl.__cancelLongPress?.()
  });
  mobile.sync();
  sandbox.setupLongPressSpeedControl();

  // Case A: Hold >500ms enters 3x, then drift >= 20px and release -> swipe blocked and rate restored to 1.25x
  surface.dispatch('touchstart', { touches: [{ clientX: 100, clientY: 100 }] }, [winTarget, playerEl, surface]);
  const lpTimer = [...timers.values()].find(t => t.delay === 500);
  assert.ok(lpTimer, 'long press timer should be armed');
  lpTimer.fn();
  assert.equal(video.playbackRate, 3.0);

  surface.dispatch('touchmove', { touches: [{ clientX: 140, clientY: 100 }] }, [winTarget, playerEl, surface]);
  assert.equal(video.currentTime, 20, 'swipe seek must be ignored while long-press 3x is active');

  const endEvt = surface.dispatch('touchend', { touches: [] }, [winTarget, playerEl, surface]);
  assert.equal(video.playbackRate, 1.25, 'touchend must restore original playback rate');
  assert.equal(endEvt.defaultPrevented, true);

  // Case B: Swipe starts before 500ms -> cancels pending long-press timer so 3x never triggers
  timers.clear();
  surface.dispatch('touchstart', { touches: [{ clientX: 100, clientY: 100 }] }, [winTarget, playerEl, surface]);
  assert.ok([...timers.values()].some(t => t.delay === 500));
  surface.dispatch('touchmove', { touches: [{ clientX: 130, clientY: 100 }] }, [winTarget, playerEl, surface]);
  assert.equal([...timers.values()].some(t => t.delay === 500), false, 'swipe must cancel pending long-press timer');
  surface.dispatch('touchend', { touches: [] }, [winTarget, playerEl, surface]);
  assert.equal(video.playbackRate, 1.25);

  // Case C: Destroy removes window listeners cleanly
  artEvents.get('destroy')?.();
  assert.equal(winTarget._getListeners('touchend').length, 0);
  assert.equal(winTarget._getListeners('touchcancel').length, 0);
  assert.equal(playerEl.__longPressActive, undefined);
});

// ---------------------------------------------------------------------------
// 2. P1-9: Modal blocks player shortcuts, Escape closes danmaku panel, ArrowRight release resets 3x
// ---------------------------------------------------------------------------
test('v1.10.9 P1-9: visible modal blocks shortcuts, Escape closes danmaku panel, keyup in input restores arrow boost', async () => {
  const playerSrc = await read('js/player.js');
  const keyDownSrc = extractFunction(playerSrc, 'handleKeyboardShortcuts');
  const keyUpSrc = extractFunction(playerSrc, 'handleKeyboardShortcutRelease');
  const stopBoostSrc = extractFunction(playerSrc, 'stopArrowBoost');
  const typingSrc = extractFunction(playerSrc, 'isTypingTarget');

  const modalEl = makeMiniEl('div', { id: 'modal', classes: ['hidden'] });
  const passwordModal = makeMiniEl('div', { id: 'passwordModal', classes: ['hidden'] });
  const actions = [];
  let danmakuClosed = 0;
  let drawerClosed = 0;
  let hint = '';

  const sandbox = {
    window: {
      PlayerEnhancements: {
        shortcutAction: e => {
          if (e.key === ' ') return { type: 'toggle' };
          if (e.key === 'Escape') return { type: 'escape' };
          return null;
        },
        clampSeek: (t, d, dur) => Math.max(0, Math.min(dur, t + d))
      },
      closeDanmakuPanel: () => { danmakuClosed++; return true; }
    },
    document: {
      getElementById: id => (id === 'modal' ? modalEl : id === 'passwordModal' ? passwordModal : null)
    },
    art: {
      playbackRate: 3,
      currentTime: 10,
      duration: 100,
      video: { paused: false },
      toggle() { actions.push('toggle'); }
    },
    shortcutHelp: { isOpen: false, close() {} },
    playerStats: { isOpen: false, hide() {} },
    episodeDrawer: { isOpen: true, close() { drawerClosed++; } },
    arrowHoldTimer: null,
    arrowBoostRate: 1.5,
    temporaryRateActive: true,
    showShortcutHint: text => { hint = text; },
    setTimeout: fn => { fn(); return 1; },
    clearTimeout() {}
  };
  vm.createContext(sandbox);
  vm.runInContext(`${typingSrc}\n${stopBoostSrc}\n${keyDownSrc}\n${keyUpSrc}`, sandbox);

  // When #modal is visible, Space and Escape are skipped completely
  modalEl.classList.remove('hidden');
  let prevented = false;
  sandbox.handleKeyboardShortcuts({ key: ' ', target: {}, preventDefault() { prevented = true; } });
  sandbox.handleKeyboardShortcuts({ key: 'Escape', target: {}, preventDefault() { prevented = true; } });
  assert.equal(actions.length, 0);
  assert.equal(danmakuClosed, 0);
  assert.equal(drawerClosed, 0);
  assert.equal(prevented, false);

  // When #passwordModal is visible, shortcuts are also skipped
  modalEl.classList.add('hidden');
  passwordModal.classList.remove('hidden');
  sandbox.handleKeyboardShortcuts({ key: ' ', target: {}, preventDefault() { prevented = true; } });
  assert.equal(actions.length, 0);
  assert.equal(prevented, false);

  // After modals hide, Escape closes danmaku panel first without closing episodeDrawer
  passwordModal.classList.add('hidden');
  sandbox.handleKeyboardShortcuts({ key: 'Escape', target: {}, preventDefault() { prevented = true; } });
  assert.equal(danmakuClosed, 1);
  assert.equal(drawerClosed, 0);
  assert.equal(prevented, true);

  // Releasing ArrowRight while focus moved into an INPUT still restores arrowBoostRate
  sandbox.handleKeyboardShortcutRelease({ key: 'ArrowRight', altKey: false, target: { tagName: 'INPUT' }, preventDefault() {} });
  assert.equal(sandbox.art.playbackRate, 1.5);
  assert.equal(sandbox.arrowBoostRate, null);
  assert.equal(sandbox.temporaryRateActive, false);
  assert.match(hint, /1\.5/);
});

// ---------------------------------------------------------------------------
// 3. P1-10: QuickPlay detailFor attaches 401 status and prepare aborts retries cleanly
// ---------------------------------------------------------------------------
test('v1.10.9 P1-10: QuickPlay stops immediately on 401 and AbortError without awaiting discovery or overwriting manual status', async () => {
  const [configSrc, qpSrc] = await Promise.all([read('js/config.js'), read('js/quick-play.js')]);

  const makeHarness = ({ detailImpl, searchImpl }) => {
    const statusNode = makeMiniEl('span');
    const statusPanel = makeMiniEl('div');
    statusPanel._slots.set('[data-quick-status]', statusNode);
    const elements = new Map([['quickPlayStatus', statusPanel], ['quickPlayChoices', makeMiniEl('div')]]);
    const detailCalls = [];
    let authCalls = 0;
    const sandbox = {
      window: {},
      URL,
      URLSearchParams,
      console,
      AbortController,
      location: new URL('https://tv.example/player.html?quick=1&title=Demo&year=2026&kind=movie&id=1&source=s1'),
      history: { replaceState() {} },
      localStorage: makeStorage({ selectedAPIs: '["s1","s2"]' }),
      document: {
        getElementById(id) {
          if (!elements.has(id)) elements.set(id, makeMiniEl('div'));
          return elements.get(id);
        },
        createElement: makeMiniEl
      },
      getApiSearchContext: source => ({ apiBaseUrl: `https://${source}.example/api` }),
      setTimeout,
      clearTimeout,
      fetch: async (url, opts) => {
        if (String(url).startsWith('/api/detail')) {
          detailCalls.push(String(url));
          return detailImpl(url, opts);
        }
        return searchImpl(url, opts);
      }
    };
    sandbox.window.handleAuthExpired = () => { authCalls++; };
    vm.createContext(sandbox);
    vm.runInContext(configSrc, sandbox);
    sandbox.window.extendAPISites({ s1: { name: '源一' }, s2: { name: '源二' } });
    vm.runInContext(qpSrc, sandbox);
    return { quick: sandbox.window.QuickPlay, statusNode, detailCalls, getAuthCalls: () => authCalls };
  };

  // 401 stops immediately without waiting on hanging discovery or retrying s2
  const authCase = makeHarness({
    detailImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }),
    searchImpl: async () => new Promise(() => {})
  });
  const authResult = await Promise.race([
    authCase.quick.prepare(),
    new Promise(resolve => setTimeout(() => resolve('TIMED_OUT'), 250))
  ]);
  assert.equal(authResult, false);
  assert.equal(authCase.detailCalls.length, 1);
  assert.equal(authCase.getAuthCalls(), 1);
  assert.match(authCase.statusNode.textContent, /登录已过期/);

  // Manual cancel during in-flight detailFor throws AbortError -> preserves manual status and stays ready for choice;
  // external stop() exits immediately without awaiting hanging discovery.
  let rejectDetail;
  const manualCase = makeHarness({
    detailImpl: async () => new Promise((_res, rej) => { rejectDetail = rej; }),
    searchImpl: async () => new Promise(() => {})
  });
  const pending = manualCase.quick.prepare();
  await new Promise(r => setImmediate(r));
  manualCase.quick.manual();
  assert.equal(manualCase.statusNode.textContent, '请选择资源');
  const abortErr = new Error('aborted');
  abortErr.name = 'AbortError';
  rejectDetail(abortErr);
  const manualState = await Promise.race([
    pending,
    new Promise(resolve => setTimeout(() => resolve('WAITING_FOR_CHOICE'), 40))
  ]);
  assert.equal(manualState, 'WAITING_FOR_CHOICE', 'manual() keeps prepare() waiting for in-place candidate choice');
  assert.equal(manualCase.statusNode.textContent, '请选择资源', 'must not overwrite manual selection status');
  manualCase.quick.stop();
  const stopResult = await Promise.race([
    pending,
    new Promise(resolve => setTimeout(() => resolve('TIMED_OUT'), 250))
  ]);
  assert.equal(stopResult, false, 'stop() must exit immediately without awaiting hanging discovery');
});

// ---------------------------------------------------------------------------
// 3b. P1-10 follow-up: multi-version manual failure expands single sources; 8s timeout retries
// ---------------------------------------------------------------------------
test('v1.10.9 P1-10 follow-up: manual version failure expands sources and detailFor timeout retries next candidate', async () => {
  const [configSrc, qpSrc] = await Promise.all([read('js/config.js'), read('js/quick-play.js')]);

  // Part A: multi-version manual choice where first selected copy has no playable episodes
  {
    const statusNode = makeMiniEl('span');
    const statusPanel = makeMiniEl('div');
    statusPanel._slots.set('[data-quick-status]', statusNode);
    const choicesEl = makeMiniEl('div');
    const elements = new Map([['quickPlayStatus', statusPanel], ['quickPlayChoices', choicesEl]]);
    const sandbox = {
      window: {},
      URL,
      URLSearchParams,
      console,
      AbortController,
      location: new URL('https://tv.example/player.html?quick=1&title=潜伏'),
      history: { replaceState() {} },
      localStorage: makeStorage({ selectedAPIs: '["s1","s2","s3"]' }),
      document: {
        getElementById(id) {
          if (!elements.has(id)) elements.set(id, makeMiniEl('div'));
          return elements.get(id);
        },
        createElement: makeMiniEl
      },
      getApiSearchContext: source => ({ apiBaseUrl: `https://${source}.example/api` }),
      setTimeout,
      clearTimeout,
      fetch: async url => {
        const str = String(url);
        if (str.startsWith('/api/detail')) {
          if (str.includes('id=1') && str.includes('s1')) {
            return { ok: true, status: 200, json: async () => ({ episodes: [] }) };
          }
          return { ok: true, status: 200, json: async () => ({ episodes: ['https://cdn.example/ok.m3u8'], episodeNames: ['第1集'] }) };
        }
        if (str.includes('s1.example')) {
          return { ok: true, status: 200, json: async () => ({ list: [{ vod_id: '1', vod_name: '潜伏', vod_year: '2009', type_name: '国产剧' }] }) };
        }
        if (str.includes('s2.example')) {
          return { ok: true, status: 200, json: async () => ({ list: [{ vod_id: '2', vod_name: '潜伏', vod_year: '2009', type_name: '国产剧' }] }) };
        }
        return { ok: true, status: 200, json: async () => ({ list: [{ vod_id: '3', vod_name: '潜伏', vod_year: '2026', type_name: '剧情片' }] }) };
      }
    };
    vm.createContext(sandbox);
    vm.runInContext(configSrc, sandbox);
    sandbox.window.extendAPISites({ s1: { name: '源一' }, s2: { name: '源二' }, s3: { name: '源三' } });
    vm.runInContext(qpSrc, sandbox);

    const run = sandbox.window.QuickPlay.prepare();
    const waitFor = async predicate => {
      for (let i = 0; i < 40; i++) {
        if (predicate()) return;
        await new Promise(r => setTimeout(r, 5));
      }
      throw new Error('timed out waiting for UI state');
    };

    await waitFor(() => choicesEl.children.length === 2 && statusNode.textContent.includes('不同版本'));
    // Pick the 2009 version (s1:1), which fails with "未找到播放地址"
    const v2009Btn = choicesEl.children.find(btn => btn.textContent.includes('2009'));
    assert.ok(v2009Btn);
    v2009Btn.onclick();

    // Must NOT return false silently: must show failure message and expand all single-source buttons
    await waitFor(() => choicesEl.children.length === 3 && statusNode.textContent.includes('未找到播放地址'));
    assert.match(statusNode.textContent, /未找到播放地址，请选择资源或返回首页/);
    const s2Btn = choicesEl.children.find(btn => btn.textContent.includes('源二'));
    assert.ok(s2Btn, 'single-source choices must expand after manual version failure');
    s2Btn.onclick();
    assert.equal(await run, true);
  }

  // Part B: detailFor() fallback 8s internal timeout throws "请求超时" (not AbortError) and retries next source
  {
    const statusNode = makeMiniEl('span');
    const statusPanel = makeMiniEl('div');
    statusPanel._slots.set('[data-quick-status]', statusNode);
    const elements = new Map([['quickPlayStatus', statusPanel], ['quickPlayChoices', makeMiniEl('div')]]);
    const detailCalls = [];
    const sandbox = {
      window: {},
      URL,
      URLSearchParams,
      console,
      AbortController,
      location: new URL('https://tv.example/player.html?quick=1&title=Demo&year=2026&kind=movie&id=1&source=s1'),
      history: { replaceState() {} },
      localStorage: makeStorage({ selectedAPIs: '["s1","s2"]' }),
      document: {
        getElementById(id) {
          if (!elements.has(id)) elements.set(id, makeMiniEl('div'));
          return elements.get(id);
        },
        createElement: makeMiniEl
      },
      getApiSearchContext: source => ({ apiBaseUrl: `https://${source}.example/api` }),
      setTimeout(fn, delay) {
        if (delay === 8000) return setTimeout(fn, 10);
        return setTimeout(fn, delay);
      },
      clearTimeout,
      fetch: async (url, opts) => {
        const str = String(url);
        if (str.startsWith('/api/detail')) {
          detailCalls.push(str);
          if (str.includes('source=s1')) {
            return new Promise((_res, rej) => {
              opts.signal.addEventListener('abort', () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                rej(err);
              }, { once: true });
            });
          }
          return { ok: true, status: 200, json: async () => ({ episodes: ['https://cdn.example/s2.m3u8'], episodeNames: ['正片'] }) };
        }
        const id = str.includes('s1.example') ? '1' : '2';
        return { ok: true, status: 200, json: async () => ({ list: [{ vod_id: id, vod_name: 'Demo', vod_year: '2026', type_name: '电影' }] }) };
      }
    };
    vm.createContext(sandbox);
    vm.runInContext(configSrc, sandbox);
    sandbox.window.extendAPISites({ s1: { name: '源一' }, s2: { name: '源二' } });
    vm.runInContext(qpSrc, sandbox);

    const ok = await sandbox.window.QuickPlay.prepare();
    assert.equal(ok, true, '8s detail timeout must retry alternate source instead of aborting prepare()');
    assert.equal(detailCalls.length, 2);
    assert.match(detailCalls[0], /source=s1/);
    assert.match(detailCalls[1], /source=s2/);
  }
});

// ---------------------------------------------------------------------------
// 4. P1-11: video-enhance caches isSupported() and loses probe WebGL2 context; player passes art
// ---------------------------------------------------------------------------
test('v1.10.9 P1-11: video-enhance caches isSupported and releases probe context; setupVideoEnhance passes art', async () => {
  const [enhanceSrc, playerSrc] = await Promise.all([read('js/video-enhance.js'), read('js/player.js')]);
  let createCalls = 0;
  let lostCalls = 0;
  const sandbox = {
    window: {},
    console,
    document: {
      createElement() {
        createCalls++;
        return {
          width: 300,
          height: 150,
          getContext: type => (type === 'webgl2'
            ? { getExtension: name => (name === 'WEBGL_lose_context' ? { loseContext: () => { lostCalls++; } } : null) }
            : null)
        };
      }
    }
  };
  vm.runInNewContext(enhanceSrc, sandbox);
  assert.equal(sandbox.window.VideoEnhance.isSupported(), true);
  assert.equal(sandbox.window.VideoEnhance.isSupported(), true);
  assert.equal(createCalls, 1, 'isSupported result must be cached');
  assert.equal(lostCalls, 1, 'probe WebGL2 context must be released immediately');

  const setupEnhanceSrc = extractFunction(playerSrc, 'setupVideoEnhance');
  assert.match(setupEnhanceSrc, /VideoEnhance\.create\(\{[^}]*\bart\b/);
});

// ---------------------------------------------------------------------------
// 5. P2-12: showIdentifier matching, video:ended cancels saveHistoryTimer & exits fullscreenWeb, 401 resolvePlayable
// ---------------------------------------------------------------------------
test('v1.10.9 P2-12: direct-link showIdentifier isolation, video:ended timer/fullscreenWeb, and 401 resolvePlayableEpisodeFromDetail', async () => {
  const playerSrc = await read('js/player.js');
  const saveFn = extractFunction(playerSrc, 'saveCurrentProgress');
  const resetFn = extractFunction(playerSrc, 'resetCurrentHistoryProgress');
  const resolveFn = extractFunction(playerSrc, 'resolvePlayableEpisodeFromDetail');

  const storage = makeStorage({
    viewingHistory: JSON.stringify([
      { title: '同名短片', sourceName: '', vod_id: '', showIdentifier: 'https://a.example/1.m3u8', episodeIndex: 0, playbackPosition: 50, duration: 300 },
      { title: '同名短片', sourceName: '', vod_id: '', showIdentifier: 'https://b.example/2.m3u8', episodeIndex: 0, playbackPosition: 120, duration: 300 }
    ])
  });
  const sandbox = {
    VIDEO_PROGRESS_PREFIX: 'videoProgress_',
    VIDEO_PROGRESS_PRUNE_INTERVAL_MS: 60000,
    lastVideoProgressPruneAt: 0,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Number,
    location: { search: '' },
    localStorage: storage,
    currentVideoTitle: '同名短片',
    currentVideoUrl: 'https://b.example/2.m3u8',
    currentEpisodes: ['https://b.example/2.m3u8'],
    currentEpisodeIndex: 0,
    videoHasEnded: false,
    getVideoId: () => 'direct_b',
    pruneVideoProgressStorage() {},
    art: { video: { currentTime: 180, duration: 300 } }
  };
  vm.createContext(sandbox);
  vm.runInContext(`${saveFn}\n${resetFn}`, sandbox);

  sandbox.saveCurrentProgress();
  const afterSave = JSON.parse(storage.getItem('viewingHistory'));
  assert.equal(afterSave[0].playbackPosition, 50, 'different direct link with same title must stay untouched');
  assert.equal(afterSave[1].playbackPosition, 180);

  sandbox.resetCurrentHistoryProgress();
  const afterReset = JSON.parse(storage.getItem('viewingHistory'));
  assert.equal(afterReset[0].playbackPosition, 50);
  assert.equal(afterReset[1].playbackPosition, 0);
  assert.equal(afterReset[1].completed, true);

  // video:ended clears saveHistoryTimer and exits fullscreenWeb
  const endedMatch = playerSrc.match(/art\.on\('video:ended',[\s\S]*?\n    \}\);/);
  assert.ok(endedMatch);
  assert.match(endedMatch[0], /clearTimeout\(saveHistoryTimer\)/);
  assert.match(endedMatch[0], /art\.fullscreenWeb\s*=\s*false/);

  // resolvePlayableEpisodeFromDetail rethrows 401 instead of returning null
  let authExpired = 0;
  const resolveSandbox = {
    window: { handleAuthExpired: () => { authExpired++; } },
    getDetailApiParamsForSource: () => '&source=s1',
    isSameOriginAuthUrl: () => true,
    isDirectPlayableVideoUrl: () => true,
    fetch: async () => ({ status: 401, ok: false, url: 'https://tv.example/api/detail?id=1' }),
    Date
  };
  vm.runInNewContext(resolveFn, resolveSandbox);
  await assert.rejects(() => resolveSandbox.resolvePlayableEpisodeFromDetail('1', 's1', 0), err => err?.status === 401);
  assert.equal(authExpired, 1);
  assert.match(playerSrc, /catch \(error\) \{\s*if \(error\?\.status === 401\)/);
});

// ---------------------------------------------------------------------------
// 6. P2-14 & C-2: recommendations abort(), disconnected guard, sourceCover fallback to placeholder
// ---------------------------------------------------------------------------
test('v1.10.9 P2-14 & C-2: recommendations guards aborted/disconnected cards, skips doubanPoster retry on sourceCover error, and exposes abort()', async () => {
  const [configSrc, qpSrc, expSrc, filterSrc, recSrc, playerSrc] = await Promise.all([
    read('js/config.js'),
    read('js/quick-play.js'),
    read('js/experience.js'),
    read('js/douban-filter.js'),
    read('js/player-recommendations.js'),
    read('js/player.js')
  ]);

  const placeholders = [];
  let doubanCalls = 0;
  let resolveCheck;
  const createdButtons = [];
  const relatedEl = makeMiniEl('div');
  const franchiseEl = makeMiniEl('div');
  const franchiseSection = makeMiniEl('section');
  const elements = new Map([
    ['relatedRecommendations', relatedEl],
    ['franchiseSection', franchiseSection],
    ['franchiseRecommendations', franchiseEl],
    ['playerSynopsis', makeMiniEl('div')],
    ['relatedTitle', makeMiniEl('b')],
    ['relatedNote', makeMiniEl('span')]
  ]);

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
    document: {
      getElementById: id => elements.get(id) || null,
      createElement: tag => {
        const el = makeMiniEl(tag);
        if (tag === 'button') createdButtons.push(el);
        return el;
      }
    }
  };
  sandbox.window = sandbox;
  sandbox.setImagePlaceholder = (_img, title) => placeholders.push(title);
  sandbox.normalizeImageUrl = url => url || '';
  sandbox.fetchVodDetail = async () => ({ episodes: [], videoInfo: { title: 'Test', doubanId: 100 } });
  sandbox.fetchVodApiJson = async url => {
    if (String(url).includes('/recommendations')) {
      return [{ id: 200, type: 'movie', title: '新片', year: '2026', pic: { normal: 'https://img3.doubanio.com/f/frodo/18c01f9a/pics/subject/movie_normal.png' } }];
    }
    if (String(url).includes('/rexxar/api/v2/movie/200')) {
      doubanCalls++;
      return {};
    }
    return { items: [] };
  };
  sandbox.SourceAvailability = {
    check: () => new Promise(resolve => { resolveCheck = resolve; }),
    coverOf: () => 'https://bad-source.example/cover.jpg'
  };
  sandbox.getApiSearchContext = () => ({ apiBaseUrl: 'https://s1.example/api' });

  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  vm.runInContext(qpSrc, sandbox);
  vm.runInContext(expSrc, sandbox);
  vm.runInContext(filterSrc, sandbox);
  vm.runInContext(recSrc, sandbox);
  sandbox.window.setImagePlaceholder = (_img, title) => placeholders.push(title);

  assert.equal(typeof sandbox.window.PlayerRecommendations.abort, 'function');
  assert.match(playerSrc, /window\.PlayerRecommendations\?\.abort\?\.\(\)/);

  await sandbox.window.PlayerRecommendations.load(true);
  const img = relatedEl.querySelector('img');
  assert.ok(img);
  resolveCheck(true);
  await new Promise(r => setImmediate(r));
  assert.equal(img.src, 'https://bad-source.example/cover.jpg');
  placeholders.length = 0;
  const callsBeforeErr = doubanCalls;
  img.onerror?.();
  assert.deepEqual(placeholders, ['新片']);
  assert.equal(doubanCalls, callsBeforeErr, 'sourceCover error must not re-enter doubanPoster()');

  // Disconnected button must ignore late SourceAvailability resolution
  await sandbox.window.PlayerRecommendations.load(true);
  const detachedBtn = createdButtons.at(-1);
  const detachedImg = detachedBtn.querySelector('img');
  detachedBtn.isConnected = false;
  const prevSrc = detachedImg.src;
  resolveCheck(true);
  await new Promise(r => setImmediate(r));
  assert.equal(detachedImg.src, prevSrc, 'detached card must not swap cover after check resolves');

  // Abort cancels pending requests cleanly
  let signalCaptured = null;
  sandbox.fetchVodDetail = async (_s, _id, opts) => {
    signalCaptured = opts.signal;
    return new Promise((_res, rej) => opts.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }));
  };
  const abortedRun = sandbox.window.PlayerRecommendations.load(true);
  await new Promise(r => setImmediate(r));
  sandbox.window.PlayerRecommendations.abort();
  assert.equal(signalCaptured?.aborted, true);
  await Promise.allSettled([abortedRun]);
});

// ---------------------------------------------------------------------------
// 7. P2-16 & C-2: switch modal picks highest versionRank, filters deleted custom_*, probes current with quick: true
// ---------------------------------------------------------------------------
test('v1.10.9 P2-16 & C-2: showSwitchResourceModal picks best quality from batch, drops deleted custom_*, and probes current with quick:true', async () => {
  const [configSrc, qpSrc, expSrc, playerSrc] = await Promise.all([
    read('js/config.js'),
    read('js/quick-play.js'),
    read('js/experience.js'),
    read('js/player.js')
  ]);
  const storage = makeStorage({
    selectedAPIs: JSON.stringify(['s1', 's2', 'custom_5', 'ghost_source']),
    customAPIs: JSON.stringify([])
  });
  const modal = makeMiniEl('div', { id: 'modal', classes: ['hidden'] });
  const modalTitle = makeMiniEl('h2', { id: 'modalTitle' });
  const modalContent = makeMiniEl('div', { id: 'modalContent' });
  const searchIds = [];
  const probeCalls = [];

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    AbortController,
    Map,
    Set,
    setTimeout,
    clearTimeout,
    localStorage: storage,
    DEFAULT_SELECTED_APIS: ['s1'],
    currentVideoTitle: '大片',
    currentEpisodeIndex: 0,
    currentEpisodeNames: ['正片'],
    currentEpisodes: ['https://cdn.example/s1.m3u8'],
    moveModalToFullscreenHost() {},
    isSameOriginAuthUrl: () => true,
    isDirectPlayableVideoUrl: url => /\.m3u8$/i.test(String(url || '')),
    readStoredList: (key, fb) => {
      try { const v = JSON.parse(storage.getItem(key) || 'null'); return Array.isArray(v) ? v : fb; } catch { return fb; }
    },
    location: { origin: 'https://tv.example', search: '?source=s1&id=1&year=2026&kind=movie' },
    document: {
      activeElement: null,
      createElement: makeMiniEl,
      getElementById: id => (id === 'modal' ? modal : id === 'modalTitle' ? modalTitle : id === 'modalContent' ? modalContent : null)
    },
    searchByAPIAndKeyWord: async (apiId, _query, opts) => {
      searchIds.push(apiId);
      if (apiId === 's1') opts.onBatch([{ vod_id: '1', vod_name: '大片', vod_year: '2026', type_name: '电影', vod_remarks: 'HD' }]);
      if (apiId === 's2') {
        opts.onBatch([
          { vod_id: 'tc', vod_name: '大片', vod_year: '2026', type_name: '电影', vod_remarks: 'TC' },
          { vod_id: 'hd', vod_name: '大片', vod_year: '2026', type_name: '电影', vod_remarks: '1080P' }
        ]);
      }
      return [];
    },
    fetchVodDetail: async (source, id) => ({ episodes: [`https://cdn.example/${source}-${id}.m3u8`], episodeNames: ['正片'] }),
    SourceSpeed: {
      probeEpisodeUrl: async (url, opts) => {
        probeCalls.push({ url, quick: Boolean(opts?.quick) });
        return { kbps: 2000, latencyMs: 30, verdict: 'smooth', transport: 'direct' };
      },
      describeResult: () => ({ label: '2.0 MB/s · 流畅', title: '' }),
      scoreResult: r => r.kbps * 1000
    }
  };
  sandbox.window = sandbox;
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
    'showSwitchResourceModal'
  ].map(name => extractFunction(playerSrc, name)).join('\n');
  vm.runInContext(`let resourceSwitchProbeController = null;\nlet resourceSwitchDetailCache = new Map();\nwindow.cancelResourceSwitchSpeedChecks = () => { resourceSwitchProbeController?.abort(); resourceSwitchProbeController = null; };\n${helpers}`, sandbox);

  await sandbox.showSwitchResourceModal();
  await new Promise(r => setTimeout(r, 20));

  assert.deepEqual(searchIds.sort(), ['s1', 's2'], 'deleted custom_5 and unknown source must be filtered out');
  const currentProbe = probeCalls.find(p => p.url.includes('s1-1'));
  const altProbe = probeCalls.find(p => p.url.includes('s2-hd'));
  assert.ok(currentProbe && currentProbe.quick === true, 'current source probe must downgrade to quick: true');
  assert.ok(altProbe, 'must pick 1080P entry over earlier TC entry from the same batch');
  assert.equal(altProbe.quick, false);
});

// ---------------------------------------------------------------------------
// 8. P2-9 & C-5: player-stats visibility check + canvas reuse, #modal backdrop click close
// ---------------------------------------------------------------------------
test('v1.10.9 P2-9 & C-5: player-stats checks computed visibility and reuses canvas nodes; #modal closes on backdrop click', async () => {
  const [statsSrc, html] = await Promise.all([read('js/player-stats.js'), read('player.html')]);
  assert.match(html, /<div id="modal"[^>]*onclick="if \(event\.target === this\) closeModal\(\)"/);

  const host = makeMiniEl('div');
  host.clientWidth = 1280;
  host.clientHeight = 720;
  const hiddenParent = makeMiniEl('div', { classes: ['art-settings'] });
  const triggerBtn = makeMiniEl('button');
  hiddenParent.appendChild(triggerBtn);
  let focusCalls = 0;
  triggerBtn.focus = () => { focusCalls++; activeElement = triggerBtn; };
  let activeElement = triggerBtn;

  const createdCanvases = [];
  let innerHtmlWrites = 0;
  const doc = {
    get activeElement() { return activeElement; },
    createElement(tag) {
      const el = makeMiniEl(tag);
      if (tag === 'canvas') {
        el.clientWidth = 120;
        el.clientHeight = 18;
        el.width = 0;
        el.height = 0;
        el.getContext = () => ({ setTransform() {}, clearRect() {}, fillRect() {}, fillStyle: '' });
        createdCanvases.push(el);
      }
      if (tag === 'div') {
        Object.defineProperty(el, 'innerHTML', {
          get: () => el._innerHTML,
          set: val => {
            el._innerHTML = String(val);
            if (val.includes('player-stats-rows')) {
              const dl = makeMiniEl('dl', { classes: ['player-stats-rows'] });
              Object.defineProperty(dl, 'innerHTML', {
                get: () => dl._innerHTML,
                set: next => { innerHtmlWrites++; dl._innerHTML = String(next); }
              });
              el._slots.set('.player-stats-rows', dl);
            }
          }
        });
      }
      return el;
    }
  };
  let intervalCb = null;
  const sandbox = {
    window: {
      devicePixelRatio: 1,
      getComputedStyle: node => ({ display: node === hiddenParent ? 'none' : 'block', visibility: 'visible' })
    },
    document: doc,
    console,
    URL,
    setTimeout: fn => { intervalCb = fn; return 1; },
    clearTimeout() {}
  };
  vm.runInNewContext(statsSrc, sandbox);

  let tick = 10;
  const stats = sandbox.window.PlayerStats.createPanel(host, {
    getVideo: () => ({ currentTime: tick, duration: 100, volume: 1, muted: false, playbackRate: 1 }),
    getHls: () => ({ bandwidthEstimate: 4_000_000, levels: [] }),
    getTracker: () => ({ bytesLastSecond: () => 500_000, summary: () => ({ fragments: 1, bytes: 500_000, averageSegment: 6, averageFirstByteMs: 50, averageLoadMs: 120, codecs: {}, host: 'cdn.example' }) }),
    getInfo: () => ({ title: 'Demo' })
  });

  stats.show();
  const initialCanvasCount = createdCanvases.length;
  assert.equal(initialCanvasCount, 3, 'should create speed/network/buffer canvases once');
  tick = 11;
  intervalCb();
  tick = 12;
  intervalCb();
  assert.equal(createdCanvases.length, initialCanvasCount, 'canvas nodes must be reused on refresh ticks');
  assert.equal(innerHtmlWrites, 0, 'rows.innerHTML must not be rebuilt every second');

  // Closing while triggerBtn ancestor has computed display:none must NOT steal focus back
  stats.hide();
  assert.equal(focusCalls, 0);
});

// ---------------------------------------------------------------------------
// 9. Perf C-1 / C-2 / C-4 / D-4: prune throttle, deferred recommendations, preview skip, isLandscapeVideo removed, errorCount kept
// ---------------------------------------------------------------------------
test('v1.10.9 Perf: prune throttled, useSelection defers recommendations, preview skips touch/low-resource, isLandscapeVideo removed & errorCount kept', async () => {
  const playerSrc = await read('js/player.js');
  assert.doesNotMatch(playerSrc, /function isLandscapeVideo\(/);
  assert.match(playerSrc, /let errorCount = 0;/);
  assert.match(playerSrc, /errorCount\+\+;/);

  // pruneVideoProgressStorage throttle
  const saveFn = extractFunction(playerSrc, 'saveCurrentProgress');
  let now = 100_000;
  let pruneCalls = 0;
  const storage = makeStorage();
  const saveSandbox = {
    VIDEO_PROGRESS_PREFIX: 'videoProgress_',
    VIDEO_PROGRESS_PRUNE_INTERVAL_MS: 60000,
    lastVideoProgressPruneAt: 0,
    URLSearchParams,
    Date: { now: () => now },
    Math,
    JSON,
    Number,
    location: { search: '?source=s1&id=1' },
    localStorage: storage,
    currentVideoTitle: 'Demo',
    currentVideoUrl: 'https://a.example/ep1.m3u8',
    currentEpisodes: ['https://a.example/ep1.m3u8'],
    currentEpisodeIndex: 0,
    videoHasEnded: false,
    getVideoId: () => 'vid1',
    pruneVideoProgressStorage() { pruneCalls++; saveSandbox.lastVideoProgressPruneAt = now; },
    art: { video: { currentTime: 20, duration: 200 } }
  };
  vm.createContext(saveSandbox);
  vm.runInContext(saveFn, saveSandbox);

  saveSandbox.saveCurrentProgress();
  assert.equal(pruneCalls, 1, 'new key triggers immediate prune');
  now += 5000;
  saveSandbox.art.video.currentTime = 25;
  saveSandbox.saveCurrentProgress();
  assert.equal(pruneCalls, 1, 'updating existing key within 60s skips prune');
  now += 61000;
  saveSandbox.art.video.currentTime = 30;
  saveSandbox.saveCurrentProgress();
  assert.equal(pruneCalls, 2, 'prune runs again after >=60s');

  // scheduleRecommendationsLoad({ force: true }) defers until playing / 3s
  const useSelectionMatch = playerSrc.match(/window\.QuickPlay\.useSelection\s*=\s*\(\{\s*item,\s*detail,\s*index\s*\}\)\s*=>\s*\{[\s\S]*?\n\};/);
  assert.ok(useSelectionMatch);
  assert.match(useSelectionMatch[0], /scheduleRecommendationsLoad\(\{\s*force:\s*true\s*\}\)/);

  // ensureProgressPreviewMedia skips on touch and low-resource devices
  const previewFn = extractFunction(playerSrc, 'ensureProgressPreviewMedia');
  let createdVideos = 0;
  const previewEl = makeMiniEl('div', { classes: ['progress-preview'] });
  const previewSandbox = {
    progressPreviewEl: previewEl,
    previewVideo: null,
    currentVideoUrl: 'https://cdn.example/master.m3u8',
    progressPreviewFailedUrl: '',
    navigator: { connection: {} },
    isLowResourcePlaybackDevice: () => true,
    isMobilePlaybackDevice: () => false,
    document: { createElement: () => { createdVideos++; return makeMiniEl('video'); } }
  };
  vm.runInNewContext(previewFn, previewSandbox);
  assert.equal(previewSandbox.ensureProgressPreviewMedia(() => true), false);
  assert.equal(createdVideos, 0);
  assert.equal(previewEl.classList.contains('is-time-only'), true);

  previewSandbox.isLowResourcePlaybackDevice = () => false;
  previewSandbox.isMobilePlaybackDevice = () => true;
  previewEl.classList.remove('is-time-only');
  assert.equal(previewSandbox.ensureProgressPreviewMedia(() => true), false);
  assert.equal(createdVideos, 0);
  assert.equal(previewEl.classList.contains('is-time-only'), true);
});
