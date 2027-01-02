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
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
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
    get now() { return now; },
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

function makeMiniEl(tag = 'div', { id = '', classes = [] } = {}) {
  const listeners = new Map();
  const classSet = new Set(classes);
  const children = [];
  const dataset = {};
  const attrs = new Map();
  const slots = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id,
    hidden: false,
    disabled: false,
    style: { display: '' },
    dataset,
    children,
    parentNode: null,
    parentElement: null,
    isConnected: true,
    scrollTop: 0,
    textContent: '',
    get nextSibling() {
      if (!el.parentNode || !Array.isArray(el.parentNode.children)) return null;
      const idx = el.parentNode.children.indexOf(el);
      return idx >= 0 && idx + 1 < el.parentNode.children.length ? el.parentNode.children[idx + 1] : null;
    },
    _innerHTML: '',
    get innerHTML() { return this._innerHTML; },
    set innerHTML(val) { this._innerHTML = String(val ?? ''); },
    classList: {
      add: (...names) => names.forEach(n => classSet.add(n)),
      remove: (...names) => names.forEach(n => classSet.delete(n)),
      contains: name => classSet.has(name),
      toggle: (name, force) => {
        const next = force === undefined ? !classSet.has(name) : Boolean(force);
        if (next) classSet.add(name);
        else classSet.delete(name);
        return next;
      }
    },
    className: '',
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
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
    dispatch(type, event = {}) {
      const ev = { target: el, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.propagationStopped = true; }, ...event };
      for (const fn of [...(listeners.get(type) || [])]) fn(ev);
      return ev;
    },
    listenerCount(type) { return (listeners.get(type) || []).length; },
    appendChild(child) {
      if (child.parentNode && Array.isArray(child.parentNode.children)) {
        const oldIdx = child.parentNode.children.indexOf(child);
        if (oldIdx >= 0) child.parentNode.children.splice(oldIdx, 1);
      }
      child.parentNode = el;
      child.parentElement = el;
      children.push(child);
      return child;
    },
    append(...nodes) {
      nodes.forEach(n => el.appendChild(n));
    },
    click() {
      el.dispatch('click');
    },
    prepend(child) {
      child.parentNode = el;
      child.parentElement = el;
      children.unshift(child);
      return child;
    },
    insertBefore(child, ref) {
      const oldIdx = children.indexOf(child);
      if (oldIdx >= 0) children.splice(oldIdx, 1);
      child.parentNode = el;
      child.parentElement = el;
      const refIdx = ref ? children.indexOf(ref) : -1;
      if (refIdx >= 0) children.splice(refIdx, 0, child);
      else children.push(child);
      return child;
    },
    remove() {
      if (el.parentNode && Array.isArray(el.parentNode.children)) {
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
      }
      el.parentNode = null;
      el.parentElement = null;
      el.isConnected = false;
    },
    replaceChildren(...nodes) {
      children.length = 0;
      nodes.forEach(n => el.appendChild(n));
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    querySelector(sel) {
      if (slots.has(sel)) return slots.get(sel);
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        for (const c of children) {
          if (c.classList?.contains(cls)) return c;
          const nested = c.querySelector?.(sel);
          if (nested) return nested;
        }
      }
      if (sel.startsWith('[') && sel.endsWith(']')) {
        const attr = sel.slice(1, -1);
        for (const c of children) {
          if (c.getAttribute?.(attr) !== null || c.hasSlotAttr?.(attr)) return c;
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
        if (sel.startsWith('.') && cur.classList?.contains(sel.slice(1))) return cur;
        if (sel === '[hidden]' && cur.hidden) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    focus() { el._focused = true; },
    scrollIntoView() {},
    _slots: slots
  };
  return el;
}

function makeStorage(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key)
  };
}

// ---------------------------------------------------------------------------
// P2-17, P2-18 (cast panel), P2-24: app-cast.js
// ---------------------------------------------------------------------------
test('v1.10.12 P2-17/18/24: app-cast anchors after #playerStage, handles Escape/focus, and tightens signature error regex', async () => {
  const castSrc = await read('js/app-cast.js');
  const timers = makeTimers();
  const main = makeMiniEl('main');
  const stage = makeMiniEl('div', { id: 'playerStage' });
  const container = makeMiniEl('div', { id: 'playerContainer' });
  const afterStage = makeMiniEl('div', { id: 'resourceInfoBarContainer' });
  stage.appendChild(container);
  main.appendChild(stage);
  main.appendChild(afterStage);

  const body = makeMiniEl('body');
  const triggerBtn = makeMiniEl('button', { id: 'castButton' });
  body.appendChild(triggerBtn);
  let activeElement = triggerBtn;
  triggerBtn.focus = () => { activeElement = triggerBtn; };

  let controlCalls = 0;
  let throwRuntimeInvalidArg = true;
  const panelCloseBtn = makeMiniEl('button', { classes: ['cast-panel-close'] });
  panelCloseBtn.focus = () => { activeElement = panelCloseBtn; };
  const panelStatus = makeMiniEl('p', { classes: ['cast-panel-status'] });
  const panelList = makeMiniEl('div', { classes: ['cast-panel-list'] });
  const panelRetry = makeMiniEl('button', { classes: ['cast-panel-retry'] });

  const sandbox = {
    URL,
    console,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    document: {
      body,
      get activeElement() { return activeElement; },
      getElementById: id => (id === 'playerStage' ? stage : id === 'playerContainer' ? container : null),
      createElement: tag => {
        const el = makeMiniEl(tag);
        Object.defineProperty(el, 'innerHTML', {
          get: () => el._innerHTML,
          set: val => {
            el._innerHTML = String(val);
            if (val.includes('cast-panel-close')) {
              el._slots.set('.cast-panel-close', panelCloseBtn);
              el._slots.set('.cast-panel-status', panelStatus);
              el._slots.set('.cast-panel-list', panelList);
              el._slots.set('.cast-panel-retry', panelRetry);
            }
          }
        });
        el.querySelectorAll = () => [panelCloseBtn, panelRetry];
        return el;
      }
    },
    window: {
      location: { href: 'https://tv.example/player.html', origin: 'https://tv.example' },
      showToast() {},
      LibreTVApp: {
        version: () => '1.2.6',
        discover() {},
        control(...args) {
          controlCalls++;
          if (throwRuntimeInvalidArg) {
            throwRuntimeInvalidArg = false;
            throw new Error('invalid argument: malformed stream URL');
          }
          return args.length;
        }
      }
    }
  };
  vm.runInNewContext(castSrc, sandbox);

  // Open panel -> focuses close button, non-modifier key stops propagation, Escape closes & restores focus
  sandbox.window.LibreTVCast.open({ url: 'https://cdn.example/a.m3u8', title: 'Ep1' });
  const panel = body.children.find(c => c.className === 'cast-panel-backdrop');
  assert.ok(panel);
  assert.equal(activeElement, panelCloseBtn);

  const spaceEv = panel.dispatch('keydown', { key: ' ' });
  assert.equal(spaceEv.propagationStopped, true);

  const escEv = panel.dispatch('keydown', { key: 'Escape' });
  assert.equal(escEv.propagationStopped, true);
  assert.equal(escEv.defaultPrevented, true);
  assert.equal(panel.hidden, true);
  assert.equal(activeElement, triggerBtn);

  // First cast succeeds -> cast-bar inserted after #playerStage, NOT inside #playerStage
  throwRuntimeInvalidArg = false;
  sandbox.window.LibreTVCast.open({ url: 'https://cdn.example/a.m3u8', title: 'Ep1' });
  sandbox.window.LibreTVCast.onDevices({ devices: [{ id: 'tv1', name: 'TV' }] });
  const devBtn = makeMiniEl('button', { classes: ['cast-device'] });
  devBtn.dataset.index = '0';
  panel.dispatch('click', { target: devBtn });
  assert.equal(controlCalls, 1);
  assert.equal(stage.children.length, 1, '#playerStage must still contain only #playerContainer');
  assert.equal(main.children[1].className, 'cast-bar player-container');
  sandbox.window.LibreTVCast.onResult({ action: 'play', deviceId: 'tv1', seq: 1, ok: true });

  // P2-24: runtime "invalid argument" error on follow() must NOT permanently disable seq (6-arg call)
  throwRuntimeInvalidArg = true;
  sandbox.window.LibreTVCast.follow({ url: 'bad-url', title: 'Bad' });
  assert.equal(controlCalls, 2);

  // Re-open and cast again: subsequent command MUST still send 6 args (seq preserved)
  const sentArgs = [];
  sandbox.window.LibreTVApp.control = (...args) => sentArgs.push(args);
  sandbox.window.LibreTVCast.open({ url: 'https://cdn.example/b.m3u8', title: 'Ep2' });
  sandbox.window.LibreTVCast.onDevices({ devices: [{ id: 'tv1', name: 'TV' }] });
  panel.dispatch('click', { target: devBtn });
  assert.equal(sentArgs.length, 1);
  assert.equal(sentArgs[0].length, 6, 'seq protection must remain enabled after runtime invalid argument');
});

// ---------------------------------------------------------------------------
// P2-18: player.js handleKeyboardShortcuts + player-stats + player-enhancements
// ---------------------------------------------------------------------------
test('v1.10.12 P2-18 & P2-27: modal selector ignores hidden ancestor, paused ArrowRight seeks immediately, pagehide saves progress', async () => {
  const [playerSrc, statsSrc, enhSrc] = await Promise.all([
    read('js/player.js'),
    read('js/player-stats.js'),
    read('js/player-enhancements.js')
  ]);

  // Verify dead globals and unused savedPosition removed, pagehide saves progress
  assert.doesNotMatch(playerSrc, /^const selectedAPIs\s*=/m);
  assert.doesNotMatch(playerSrc, /^const customAPIs\s*=/m);
  assert.doesNotMatch(playerSrc, /const savedPosition\s*=/);
  assert.doesNotMatch(playerSrc, /disclaimerModal|firstRunGuideModal|tagManageModal/);
  assert.match(playerSrc, /window\.addEventListener\('pagehide',\s*\(\)\s*=>\s*\{\s*saveCurrentProgress\(\);/);

  // HandleKeyboardShortcuts checks [aria-modal="true"] ancestor visibility and paused ArrowRight seeks immediately
  const backdrop = makeMiniEl('div', { classes: ['cast-panel-backdrop'] });
  const dialog = makeMiniEl('div', { classes: ['cast-panel'] });
  dialog.setAttribute('aria-modal', 'true');
  backdrop.appendChild(dialog);
  backdrop.hidden = true;

  let hint = '';
  let scheduled = null;
  const art = {
    currentTime: 10,
    duration: 100,
    playbackRate: 1,
    video: { paused: true },
    toggle() {}
  };
  const sandbox = {
    window: {
      PlayerEnhancements: {
        shortcutAction: e => (e.key === 'ArrowRight' ? { type: 'seek-forward-hold' } : e.key === ' ' ? { type: 'toggle' } : null),
        clampSeek: (t, d, dur) => Math.max(0, Math.min(dur, t + d))
      }
    },
    document: {
      querySelectorAll: () => [dialog, backdrop],
      getElementById: () => null
    },
    art,
    arrowHoldTimer: null,
    arrowBoostRate: null,
    temporaryRateActive: false,
    showShortcutHint: text => { hint = text; },
    setTimeout: fn => { scheduled = fn; return 1; },
    clearTimeout() { scheduled = null; }
  };
  vm.createContext(sandbox);
  vm.runInContext([
    extractFunction(playerSrc, 'isTypingTarget'),
    extractFunction(playerSrc, 'stopArrowBoost'),
    extractFunction(playerSrc, 'handleKeyboardShortcuts')
  ].join('\n'), sandbox);

  // Hidden backdrop ancestor means dialog is closed -> paused ArrowRight seeks +5 immediately
  sandbox.handleKeyboardShortcuts({ key: 'ArrowRight', target: {}, preventDefault() {} });
  assert.equal(art.currentTime, 15);
  assert.equal(scheduled, null);
  assert.match(hint, /快进 5 秒/);

  // Visible cast backdrop blocks shortcuts
  backdrop.hidden = false;
  sandbox.handleKeyboardShortcuts({ key: 'ArrowRight', target: {}, preventDefault() {} });
  assert.equal(art.currentTime, 15);

  // Verify player-stats stops propagation of non-Escape conflict keys
  const statsHost = makeMiniEl('div');
  const statsRows = makeMiniEl('dl', { classes: ['player-stats-rows'] });
  const statsSandbox = {
    window: {},
    document: {
      activeElement: null,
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
    console,
    URL,
    setTimeout: () => 1,
    clearTimeout() {}
  };
  vm.runInNewContext(statsSrc, statsSandbox);
  const panel = statsSandbox.window.PlayerStats.createPanel(statsHost, {
    getVideo: () => ({ currentTime: 0, duration: 100, volume: 1, muted: false, playbackRate: 1 }),
    getHls: () => null,
    getTracker: () => null,
    getInfo: () => ({})
  });
  panel.show();
  const statsEl = statsHost.children[0];
  assert.equal(statsEl.dispatch('keydown', { key: ' ' }).propagationStopped, true);
  assert.equal(statsEl.dispatch('keydown', { key: 'ArrowRight' }).propagationStopped, true);

  // Verify episodeDrawer and shortcutHelp manage focus and stop conflict key propagation
  const enhHost = makeMiniEl('div');
  const opener = makeMiniEl('button');
  let active = opener;
  opener.focus = () => { active = opener; };
  const enhSandbox = {
    window: {},
    document: {
      get activeElement() { return active; },
      createElement: tag => {
        const el = makeMiniEl(tag);
        const btn = makeMiniEl('button');
        btn.focus = () => { active = btn; };
        el._slots.set('button', btn);
        el._slots.set('.is-current', btn);
        el._slots.set('.player-episode-drawer-close', btn);
        return el;
      }
    },
    URL
  };
  vm.runInNewContext(enhSrc, enhSandbox);
  const drawer = enhSandbox.window.PlayerEnhancements.createEpisodeDrawer({
    host: enhHost,
    getEpisodes: () => ['a', 'b'],
    getNames: () => [],
    getIndex: () => 0,
    onSelect() {}
  });
  drawer.open();
  assert.notEqual(active, opener);
  assert.equal(drawer.element.dispatch('keydown', { key: 'n' }).propagationStopped, true);
  drawer.element.dispatch('keydown', { key: 'Escape' });
  assert.equal(drawer.isOpen, false);
  assert.equal(active, opener);

  const help = enhSandbox.window.PlayerEnhancements.createShortcutHelp(enhHost);
  help.toggle();
  assert.notEqual(active, opener);
  const helpEl = enhHost.children[1];
  assert.equal(helpEl.dispatch('keydown', { key: 'm' }).propagationStopped, true);
  helpEl.dispatch('keydown', { key: 'Escape' });
  assert.equal(help.isOpen, false);
  assert.equal(active, opener);
});

// ---------------------------------------------------------------------------
// P2-19, P2-20, P2-21, UX-6: player.js recovery, MP4 quality reset, yellow filter & custom name
// ---------------------------------------------------------------------------
test('v1.10.12 P2-19/20/21 & UX-6: _notFoundRetries resets, MP4 resets quality, switch modal filters adult & allows missing year', async () => {
  const [enhSrc, qpSrc, expSrc, playerSrc] = await Promise.all([
    read('js/player-enhancements.js'),
    read('js/quick-play.js'),
    read('js/experience.js'),
    read('js/player.js')
  ]);

  // P2-19: createPlaybackRecovery.progress/reset clear _notFoundRetries
  const enhSandbox = { window: {} };
  vm.runInNewContext(enhSrc, enhSandbox);
  const rec = enhSandbox.window.PlayerEnhancements.createPlaybackRecovery();
  rec._notFoundRetries = 1;
  rec.progress();
  assert.equal(rec._notFoundRetries, 0);
  rec._notFoundRetries = 1;
  rec.reset();
  assert.equal(rec._notFoundRetries, 0);
  assert.match(playerSrc, /recovery\._notFoundRetries = 0;/);
  assert.match(playerSrc, /playbackRecovery\._notFoundRetries = 0;/);

  // P2-20: switchEpisodeSource calls updateHlsQualityControl on non-m3u8 branch
  const switchFn = extractFunction(playerSrc, 'switchEpisodeSource');
  let qualityUpdates = 0;
  const video = { currentSrc: '', src: '', removeAttribute() {}, load() {} };
  const switchSandbox = {
    art: { video, type: 'm3u8', option: {}, notice: {}, loading: {}, pause() {} },
    episodeSwitchToken: 0,
    isM3u8StreamUrl: () => false,
    runProgrammaticPause: fn => fn(),
    destroyCurrentHls() {},
    updateHlsQualityControl: () => { qualityUpdates++; },
    armLoadingHintTimer() {}
  };
  vm.runInNewContext(switchFn, switchSandbox);
  switchSandbox.switchEpisodeSource('https://cdn.example/direct.mp4');
  assert.equal(qualityUpdates, 1);

  // P2-21 + UX-6: switch modal filters adult sources, resolves unchecked custom_*, allows missing year, shows cached current episode count
  const storage = makeStorage({
    selectedAPIs: JSON.stringify(['s1', 'adult1', 's_noyear', 'custom_1']),
    customAPIs: JSON.stringify([
      { name: '当前自建源', api: 'https://c0.example/api', isAdult: false },
      { name: '成人自建源', api: 'https://c1.example/api', isAdult: true }
    ]),
    yellowFilterEnabled: 'true'
  });
  const modal = makeMiniEl('div', { id: 'modal', classes: ['hidden'] });
  const modalTitle = makeMiniEl('h2', { id: 'modalTitle' });
  const modalContent = makeMiniEl('div', { id: 'modalContent' });
  const grid = makeMiniEl('div', { classes: ['resource-switch-grid'] });
  const progress = makeMiniEl('p', { classes: ['resource-switch-progress'] });
  Object.defineProperty(modalContent, 'innerHTML', {
    get: () => modalContent._innerHTML,
    set: val => {
      modalContent._innerHTML = String(val);
      if (val.includes('resource-switch-grid')) {
        modalContent._slots.set('.resource-switch-grid', grid);
        modalContent._slots.set('.resource-switch-progress', progress);
      }
    }
  });
  const searched = [];
  const swSandbox = {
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
    currentVideoTitle: '测试片',
    currentEpisodeIndex: 0,
    currentEpisodeNames: ['第1集'],
    currentEpisodes: ['ep1.m3u8', 'ep2.m3u8', 'ep3.m3u8'],
    moveModalToFullscreenHost() {},
    escapeHtmlAttr: v => String(v ?? ''),
    isYellowFilterEnabled: () => storage.getItem('yellowFilterEnabled') !== 'false',
    readStoredList: (key, fb) => {
      try { const v = JSON.parse(storage.getItem(key) || 'null'); return Array.isArray(v) ? v : fb; } catch { return fb; }
    },
    location: { origin: 'https://tv.example', search: '?source=custom_0&id=1&year=2026&kind=tv' },
    document: {
      activeElement: null,
      createElement: tag => {
        const el = makeMiniEl(tag);
        Object.defineProperty(el, 'innerHTML', {
          get: () => el._innerHTML,
          set: val => {
            el._innerHTML = String(val);
            if (val.includes('resource-switch-row-meta')) {
              el._slots.set('.resource-switch-row-meta', makeMiniEl('div', { classes: ['resource-switch-row-meta'] }));
              el._slots.set('[data-speed-badge]', makeMiniEl('span'));
              el._slots.set('[data-episode-count]', makeMiniEl('small'));
            }
          }
        });
        return el;
      },
      getElementById: id => (id === 'modal' ? modal : id === 'modalTitle' ? modalTitle : id === 'modalContent' ? modalContent : null)
    },
    searchByAPIAndKeyWord: async (apiId, _q, opts) => {
      searched.push(apiId);
      if (apiId === 's1') opts.onBatch([{ vod_id: '2', vod_name: '测试片', vod_year: '2026', type_name: '电视剧' }]);
      if (apiId === 's_noyear') opts.onBatch([{ vod_id: '3', vod_name: '测试片', vod_year: '', type_name: '电视剧' }]);
      return [];
    },
    testVideoSourceSpeed: async () => ({ kbps: 1000, latencyMs: 20, verdict: 'smooth', episodes: 3, error: null }),
    SourceSpeed: { describeResult: () => ({ label: '1 MB/s', title: '' }), scoreResult: r => r.kbps * 1000 },
    API_SITES: {
      s1: { name: '源一', api: 'https://s1.example/api' },
      s_noyear: { name: '无年份源', api: 'https://s2.example/api' },
      adult1: { name: '成人源', api: 'https://a.example/api', adult: true }
    }
  };
  swSandbox.window = swSandbox;
  vm.createContext(swSandbox);
  vm.runInContext(qpSrc, swSandbox);
  vm.runInContext(expSrc, swSandbox);
  vm.runInContext(`let resourceSwitchProbeController = null;\nlet resourceSwitchDetailCache = new Map();\nwindow.cancelResourceSwitchSpeedChecks = () => {};\n` + [
    'getSourceDisplayName',
    'formatSpeedDisplay',
    'scoreResourceSpeedForSort',
    'compareResourceSwitchRows',
    'reorderResourceSwitchRows',
    'showSwitchResourceModal'
  ].map(name => extractFunction(playerSrc, name)).join('\n'), swSandbox);

  await swSandbox.showSwitchResourceModal();
  await new Promise(r => setTimeout(r, 20));

  assert.deepEqual(searched.sort(), ['s1', 's_noyear'], 'adult built-in and adult custom sources must be filtered');
  const currentRow = grid.children.find(r => r.dataset.current === 'true');
  assert.ok(currentRow);
  assert.match(currentRow.innerHTML, /当前自建源/, 'unchecked custom_0 must resolve its real name');
  assert.match(currentRow.innerHTML, /3集/, 'current row must display cached episode count immediately');
  const noYearRow = grid.children.find(r => r.dataset.yearKnown === 'false');
  assert.ok(noYearRow, 'missing-year candidate must be included');
  assert.match(noYearRow.innerHTML, /年份未知/);
  assert.equal(grid.children[grid.children.length - 1], noYearRow, 'missing-year candidate must sort at the end');

  // Verify setupPlayerStats uses getSourceDisplayName
  assert.match(playerSrc, /source:\s*getSourceDisplayName\(/);
});

// ---------------------------------------------------------------------------
// P2-22: quick-play.js resolveSwitchIndex filters unplayable slots while preserving index
// ---------------------------------------------------------------------------
test('v1.10.12 P2-22: resolveSwitchIndex skips unplayable URLs and preserves original episode indices', async () => {
  const qpSrc = await read('js/quick-play.js');
  const modal = makeMiniEl('div', { id: 'modal', classes: ['hidden'] });
  const modalTitle = makeMiniEl('h2', { id: 'modalTitle' });
  const modalContent = makeMiniEl('div', { id: 'modalContent' });
  const sandbox = {
    URL,
    URLSearchParams,
    location: { origin: 'https://tv.example', search: '?source=s1&id=1&index=0&kind=tv' },
    document: {
      createElement: makeMiniEl,
      getElementById: id => (id === 'modal' ? modal : id === 'modalTitle' ? modalTitle : id === 'modalContent' ? modalContent : null)
    },
    window: {
      SourceUtils: { isPlayableMediaUrl: u => /^https?:\/\//.test(String(u || '')) },
      closeModal() {}
    }
  };
  vm.runInNewContext(qpSrc, sandbox);
  const promise = sandbox.window.QuickPlay.resolveSwitchIndex(
    { episodes: ['invalid', 'https://cdn.example/ep2.m3u8', ''], episodeNames: ['占位', '第2集', '空'] },
    { source_code: 's2', vod_id: '2' }
  );
  assert.equal(modalContent.children.length, 1);
  assert.equal(modalContent.children[0].textContent, '第2集');
  modalContent.children[0].onclick();
  assert.equal(await promise, 1);
});

// ---------------------------------------------------------------------------
// P2-23: danmaku.js empty first window fallback, retry cap/backoff, skip variety/showlist, rate cache eviction
// ---------------------------------------------------------------------------
test('v1.10.12 P2-23: danmaku preserves lazy fallback on empty window, caps failed retries, and skips variety/showlist for dramas', async () => {
  const danmakuSrc = await read('js/danmaku.js');
  let varietyCalls = 0;
  let episodeListCalls = 0;
  const minuteHits = new Map();
  const sandbox = {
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
            titleTxt: '普通芒果剧',
            cat_id: 2,
            year: '2026',
            seriesPlaylinks: ['https://www.mgtv.com/b/11/22.html']
          }]
        }
      }
    }), { status: 200 }),
    window: {
      fetchVodApiJson: async url => {
        if (url.includes('variety/showlist')) {
          varietyCalls++;
          return { data: { tab_m: [], list: [] } };
        }
        if (url.includes('episode/list')) {
          episodeListCalls++;
          return { data: { list: [{ video_id: '22', t1: '第1集', time: '45:00', isIntact: '1' }] } };
        }
        if (url.includes('rdbarrage')) {
          const min = Number(new URL(url).searchParams.get('time')) / 60000;
          minuteHits.set(min, (minuteHits.get(min) || 0) + 1);
          return null; // Simulate persistent 401 / upstream outage
        }
        return null;
      }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(danmakuSrc, sandbox);

  const result = await sandbox.window.Danmaku.load({ title: '普通芒果剧', year: '2026', kind: 'tv', duration: 0, from: 0 });
  assert.ok(result, 'lazy-loadable MangoTV source must be kept even when first window is empty');
  assert.equal(typeof result.loadAround, 'function');
  assert.equal(episodeListCalls, 1);
  assert.equal(varietyCalls, 0, 'non-variety drama must skip variety/showlist requests');
  assert.equal(minuteHits.get(0), 1);

  // Second call triggers the 1 quick retry (attempt 2), then enters backoff so third immediate call does NOT fire
  await result.loadAround(0, 0);
  assert.equal(minuteHits.get(0), 2);
  await result.loadAround(0, 0);
  assert.equal(minuteHits.get(0), 2, 'minute in backoff window must not be hammered immediately');
});

// ---------------------------------------------------------------------------
// P2-25 & UX-6: cast-receiver.js same-origin 401 check, HLS canplay seek, playing/volumechange & 3s fade
// ---------------------------------------------------------------------------
test('v1.10.12 P2-25 & UX-6: cast-receiver checks same-origin 401, retries HLS seek on canplay, fades overlay after 3s', async () => {
  const [enhSrc, castSrc] = await Promise.all([read('js/player-enhancements.js'), read('js/cast-receiver.js')]);
  const timers = makeTimers();
  const statusEl = makeMiniEl('div', { id: 'castStatus', classes: ['cast-status'] });
  const titleEl = makeMiniEl('div', { id: 'castTitle', classes: ['cast-title'] });
  const videoEl = makeMiniEl('video', { id: 'castVideo' });
  videoEl.readyState = 0;
  videoEl.duration = 200;
  videoEl.currentTime = 0;
  videoEl.paused = false;
  videoEl.ended = false;
  videoEl.muted = true;
  videoEl.play = () => Promise.resolve();
  let seekWrites = 0;
  let storedTime = 0;
  Object.defineProperty(videoEl, 'currentTime', {
    get: () => storedTime,
    set: v => {
      seekWrites++;
      // Ignore first seek on loadedmetadata; accept retry on canplay
      if (seekWrites >= 2) storedTime = v;
    }
  });
  let hlsInst = null;
  class FakeHls {
    static isSupported() { return true; }
    static Events = { MANIFEST_PARSED: 'mp', ERROR: 'err', FRAG_LOADED: 'fl' };
    static ErrorTypes = { NETWORK_ERROR: 'net', MEDIA_ERROR: 'med' };
    constructor() { this.handlers = new Map(); hlsInst = this; }
    on(e, fn) { this.handlers.set(e, fn); }
    emit(e, d) { this.handlers.get(e)?.(e, d); }
    loadSource() {}
    attachMedia() {}
    destroy() {}
  }
  const loc = { origin: 'https://tv.example', search: `?url=${encodeURIComponent('https://third.example/a.m3u8')}&position=60` };
  const sandbox = {
    URL,
    URLSearchParams,
    console,
    Date: { now: () => timers.now },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    Hls: FakeHls,
    location: loc,
    document: {
      title: '',
      addEventListener() {},
      getElementById: id => (id === 'castVideo' ? videoEl : id === 'castStatus' ? statusEl : id === 'castTitle' ? titleEl : null)
    },
    window: { location: loc, addEventListener() {} }
  };
  vm.createContext(sandbox);
  vm.runInContext(enhSrc, sandbox);
  vm.runInContext(castSrc, sandbox);
  sandbox.window.initCastReceiver();

  // Third-party 401 must NOT say 需要登录验证
  hlsInst.emit('err', { fatal: true, type: 'net', response: { code: 401 }, context: { url: 'https://third.example/a.m3u8' } });
  assert.doesNotMatch(statusEl.textContent, /登录验证/);
  assert.match(statusEl.textContent, /失败/);

  // HLS canplay retries initial seek when loadedmetadata did not stick
  videoEl.dispatch('loadedmetadata');
  assert.equal(storedTime, 0);
  videoEl.dispatch('canplay');
  assert.equal(storedTime, 60);

  // playing + 3s timer fades overlay; volumechange updates muted text
  videoEl.dispatch('playing');
  assert.match(statusEl.textContent, /已静音投屏播放/);
  assert.equal(statusEl.classList.contains('is-faded'), false);
  timers.advance(3000);
  assert.equal(statusEl.classList.contains('is-faded'), true);
  assert.equal(titleEl.classList.contains('is-faded'), true);

  videoEl.muted = false;
  videoEl.dispatch('volumechange');
  assert.equal(statusEl.textContent, '正在投屏播放');
  assert.equal(statusEl.classList.contains('is-faded'), false);
  timers.advance(3000);
  assert.equal(statusEl.classList.contains('is-faded'), true);
});

// ---------------------------------------------------------------------------
// P2-26: player-download.js cross-origin direct text, cancelling state, byte-capped buffer
// ---------------------------------------------------------------------------
test('v1.10.12 P2-26: player-download reports cross-origin direct open, guards cancelling state, and caps buffered bytes', async () => {
  const [enhSrc, dlSrc] = await Promise.all([read('js/player-enhancements.js'), read('js/player-download.js')]);
  const body = makeMiniEl('body');
  const toasts = [];
  const makeDlEl = tag => {
    const el = makeMiniEl(tag);
    Object.defineProperty(el, 'innerHTML', {
      get: () => el._innerHTML,
      set: val => {
        el._innerHTML = String(val);
        if (val.includes('download-panel-close')) {
          const bar = makeMiniEl('div', { classes: ['download-panel-bar'] });
          bar.firstElementChild = makeMiniEl('span');
          el._slots.set('.download-panel-title', makeMiniEl('strong'));
          el._slots.set('.download-panel-close', makeMiniEl('button'));
          el._slots.set('.download-panel-bar', bar);
          el._slots.set('.download-panel-text', makeMiniEl('p'));
          el._slots.set('.download-panel-actions', makeMiniEl('div'));
        }
      }
    });
    return el;
  };
  let abortWriterResolve = null;
  let fetchedSegs = 0;
  const segPayloads = [new Uint8Array(64), new Uint8Array(64), new Uint8Array(64), new Uint8Array(64)];
  const sandbox = {
    URL,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    DataView,
    DOMException,
    AbortController,
    Blob,
    console,
    Date,
    setTimeout,
    clearTimeout,
    fetch: async url => {
      if (String(url).endsWith('.m3u8')) {
        const text = '#EXTM3U\n#EXTINF:5,\ns0.ts\n#EXTINF:5,\ns1.ts\n#EXTINF:5,\ns2.ts\n#EXTINF:5,\ns3.ts\n';
        return { ok: true, status: 200, url, arrayBuffer: async () => new TextEncoder().encode(text).buffer };
      }
      fetchedSegs++;
      return { ok: true, status: 200, url, arrayBuffer: async () => segPayloads[fetchedSegs - 1].buffer };
    },
    document: { body, head: makeMiniEl('head'), createElement: makeDlEl },
    window: {
      location: { origin: 'https://tv.example', href: 'https://tv.example/player.html' },
      addEventListener() {},
      removeEventListener() {},
      showToast: msg => toasts.push(msg),
      HlsAdFilter: { filterPlaylist: t => ({ content: t }) }
    }
  };
  sandbox.location = sandbox.window.location;
  vm.createContext(sandbox);
  vm.runInContext(enhSrc, sandbox);
  vm.runInContext(dlSrc, sandbox);

  assert.ok(sandbox.window.PlayerDownload.logic.MAX_BUFFERED_BYTES >= 48 * 1024 * 1024);
  assert.ok(sandbox.window.PlayerDownload.logic.MAX_BUFFERED_BYTES <= 64 * 1024 * 1024);

  // Cross-origin direct MP4 shows open-in-new-window message
  sandbox.window.PlayerDownload.start({ url: 'https://cdn.other.example/movie.mp4', fileName: 'Movie' });
  await new Promise(r => setTimeout(r, 20));
  const panel = body.children.find(c => c.className === 'download-panel');
  assert.ok(panel);
  assert.match(panel.querySelector('.download-panel-text').textContent, /已在新窗口打开/);

  // Cancelling state prevents reopening stale progress panel while writer.abort() is pending
  let releaseFirstWrite;
  sandbox.window.showSaveFilePicker = async () => ({
    createWritable: async () => ({
      write: () => new Promise(res => { releaseFirstWrite = res; }),
      close: async () => {},
      abort: () => new Promise(res => { abortWriterResolve = res; })
    })
  });
  sandbox.window.PlayerDownload.start({ url: 'https://tv.example/list.m3u8', fileName: 'Slow', format: 'ts' });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(sandbox.window.PlayerDownload.running, true);
  // Click Cancel -> Confirm Cancel
  panel.querySelector('.download-panel-actions').children[0].onclick();
  panel.querySelector('.download-panel-actions').children[1].onclick();
  assert.equal(panel.hidden, true);
  assert.equal(sandbox.window.PlayerDownload.running, false);
  // Trying to open menu while aborting must NOT unhide the stale panel
  sandbox.window.PlayerDownload.start({ url: 'https://tv.example/list2.m3u8', fileName: 'Next', format: 'ts' });
  assert.equal(panel.hidden, true);
  releaseFirstWrite?.();
  await new Promise(r => setTimeout(r, 20));
  abortWriterResolve?.();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(sandbox.window.PlayerDownload.running, false);

  // Byte cap backpressure: with maxBufferedBytes=64 and seg0 held in writer, seg1 (64B) pauses further prefetches until seg0 completes
  let capFetched = 0;
  let releaseCapWrite;
  sandbox.fetch = async url => {
    if (String(url).endsWith('.m3u8')) {
      const text = '#EXTM3U\n#EXTINF:5,\nc0.ts\n#EXTINF:5,\nc1.ts\n#EXTINF:5,\nc2.ts\n#EXTINF:5,\nc3.ts\n#EXTINF:5,\nc4.ts\n#EXTINF:5,\nc5.ts\n';
      return { ok: true, status: 200, url, arrayBuffer: async () => new TextEncoder().encode(text).buffer };
    }
    capFetched++;
    return { ok: true, status: 200, url, arrayBuffer: async () => new Uint8Array(64).buffer };
  };
  let firstWriteSeen = false;
  sandbox.window.showSaveFilePicker = async () => ({
    createWritable: async () => ({
      write: () => {
        if (!firstWriteSeen) {
          firstWriteSeen = true;
          return new Promise(res => { releaseCapWrite = res; });
        }
        return Promise.resolve();
      },
      close: async () => {},
      abort: async () => {}
    })
  });
  const capJob = sandbox.window.PlayerDownload.logic.createJob({
    url: 'https://tv.example/cap.m3u8',
    fileName: 'Cap',
    format: 'ts',
    maxBufferedBytes: 64
  });
  await new Promise(r => setTimeout(r, 40));
  assert.ok(capFetched <= 4, `byte cap should bound lookahead fetches, got ${capFetched}`);
  releaseCapWrite?.();
  await capJob.promise;
  assert.equal(capFetched, 6);
});

// ---------------------------------------------------------------------------
// P2-28 & UX-9: css/player.css, mobile-fullscreen.js, watch.js
// ---------------------------------------------------------------------------
test('v1.10.12 P2-28 & UX-9: hidden mobile chrome blocks pointer events, dead hover removed, episodes closes setting, watch.js preserves subpath & manual href', async () => {
  const [css, fsSrc, watchSrc, playerHtml] = await Promise.all([
    read('css/player.css'),
    read('js/mobile-fullscreen.js'),
    read('js/watch.js'),
    read('player.html')
  ]);
  assert.match(css, /transition:opacity \.18s ease,visibility 0s linear \.18s/);
  assert.match(css, /\.mobile-fullscreen-chrome button\s*\{[^}]*pointer-events:none;/);
  assert.match(css, /\.mobile-fullscreen-chrome-visible \.mobile-fullscreen-chrome button,[\s\S]*?pointer-events:auto;/);
  assert.doesNotMatch(css, /\.resource-switch-btn:hover\s*\{\s*background:\s*#f5e9d7;/);
  assert.match(playerHtml, /正在准备播放器/);
  assert.match(css, /#playerContainer:has\(#player-loading\[style\*="display: flex"\]\) \.art-loading/);

  // mobile-fullscreen episodes button closes art.setting
  const playerEl = makeMiniEl('div');
  const fsEl = makeMiniEl('div');
  const episodesBtn = makeMiniEl('button', { classes: ['mobile-fullscreen-episodes'] });
  const moreBtn = makeMiniEl('button', { classes: ['mobile-fullscreen-more'] });
  const exitBtn = makeMiniEl('button', { classes: ['mobile-fullscreen-exit'] });
  const playBtn = makeMiniEl('button', { classes: ['mobile-fullscreen-play'] });
  const seekEl = makeMiniEl('input', { classes: ['mobile-fullscreen-seek'] });
  const timeEl = makeMiniEl('span', { classes: ['mobile-fullscreen-time'] });
  const titleEl = makeMiniEl('span', { classes: ['mobile-fullscreen-title'] });
  const labelEl = makeMiniEl('span', { classes: ['mobile-fullscreen-level-label'] });
  const fillEl = makeMiniEl('span', { classes: ['mobile-fullscreen-level-fill'] });
  playerEl.append = (...nodes) => nodes.forEach(n => playerEl.appendChild(n));
  const fsSandbox = {
    window: {},
    document: {
      title: 'T',
      createElement: tag => {
        const el = makeMiniEl(tag);
        Object.defineProperty(el, 'innerHTML', {
          get: () => el._innerHTML,
          set: val => {
            el._innerHTML = String(val);
            if (val.includes('mobile-fullscreen-episodes')) {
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
  vm.runInNewContext(fsSrc, fsSandbox);
  const art = { video: makeMiniEl('video'), controls: { show: false }, setting: { show: true }, toggle() {} };
  art.video.paused = false;
  art.video.duration = 100;
  art.video.currentTime = 10;
  let episodesOpened = false;
  fsSandbox.window.createMobileFullscreenControls(playerEl, art, {
    title: () => 'Demo',
    hasEpisodes: () => true,
    onEpisodes: () => { episodesOpened = true; },
    isFullscreen: () => true,
    isTouchDevice: () => true
  });
  episodesBtn.dispatch('click');
  assert.equal(art.setting.show, false);
  assert.equal(episodesOpened, true);

  // watch.js subpath compatibility + DOMContentLoaded #manual-redirect.href sync
  let replacedUrl = '';
  const manualLink = { href: 'player.html' };
  const docListeners = new Map();
  const watchSandbox = {
    URL,
    URLSearchParams,
    window: {
      location: {
        origin: 'https://tv.example',
        href: 'https://tv.example/sub/watch.html?title=Demo&id=9',
        search: '?title=Demo&id=9',
        replace(u) { replacedUrl = u; }
      }
    },
    document: {
      referrer: '',
      readyState: 'loading',
      querySelector: () => ({ content: '' }),
      getElementById: id => (id === 'manual-redirect' ? manualLink : null),
      addEventListener: (ev, fn) => docListeners.set(ev, fn)
    },
    localStorage: makeStorage()
  };
  vm.runInNewContext(watchSrc, watchSandbox);
  assert.ok(replacedUrl.startsWith('https://tv.example/sub/player.html?'), `expected subpath redirect, got ${replacedUrl}`);
  assert.equal(manualLink.href, 'player.html');
  docListeners.get('DOMContentLoaded')?.();
  assert.equal(manualLink.href, replacedUrl);
});
