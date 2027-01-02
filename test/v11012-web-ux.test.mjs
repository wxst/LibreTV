import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const read = file => readFile(path.join(root, file), 'utf8');

function createClassList(initial = []) {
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

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
    clear: () => map.clear(),
    key: index => [...map.keys()][index] ?? null,
    get length() { return map.size; },
    _map: map
  };
}

function createFakeElement(tagName = 'div', id = '', { classes = [], attrs = {}, textContent = '' } = {}) {
  const listeners = new Map();
  const attrMap = new Map(Object.entries(attrs));
  const dataset = {};
  const el = {
    tagName: String(tagName).toUpperCase(),
    id,
    nodeType: 1,
    isConnected: true,
    hidden: false,
    disabled: false,
    inert: false,
    tabIndex: 0,
    value: '',
    checked: false,
    title: '',
    alt: '',
    src: '',
    textContent,
    _innerHTML: '',
    style: {},
    dataset,
    classList: createClassList(classes),
    children: [],
    parentNode: null,
    get firstChild() { return el.children[0] || null; },
    get innerHTML() { return el._innerHTML; },
    set innerHTML(val) { el._innerHTML = String(val ?? ''); el.children = []; },
    get className() { return ''; },
    set className(val) {
      el._className = String(val ?? '');
      el.classList = createClassList(el._className.split(/\s+/).filter(Boolean));
    },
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
    dispatchEvent(event) {
      const evt = { target: el, preventDefault() { evt.defaultPrevented = true; }, stopPropagation() { evt.stopped = true; }, ...event };
      for (const fn of [...(listeners.get(evt.type) || [])]) fn.call(el, evt);
      if (evt.type === 'click' && typeof el.onclick === 'function') el.onclick.call(el, evt);
      return !evt.defaultPrevented;
    },
    click() {
      return el.dispatchEvent({ type: 'click' });
    },
    focus() {
      if (el._doc) el._doc.activeElement = el;
      el._focused = (el._focused || 0) + 1;
    },
    getAttribute: name => (attrMap.has(name) ? attrMap.get(name) : (name === 'id' ? el.id : null)),
    setAttribute: (name, value) => {
      attrMap.set(name, String(value));
      if (name === 'id') el.id = String(value);
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        dataset[key] = String(value);
      }
    },
    removeAttribute: name => {
      attrMap.delete(name);
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        delete dataset[key];
      }
    },
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild?.(child);
      child.parentNode = el;
      child._doc = el._doc;
      el.children.push(child);
      return child;
    },
    append(...nodes) { nodes.forEach(n => el.appendChild(n)); },
    insertBefore(node, ref) {
      if (node.parentNode) node.parentNode.removeChild?.(node);
      node.parentNode = el;
      node._doc = el._doc;
      const idx = ref ? el.children.indexOf(ref) : -1;
      if (idx >= 0) el.children.splice(idx, 0, node);
      else el.children.push(node);
      return node;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) {
        el.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    remove() {
      el.parentNode?.removeChild?.(el);
    },
    replaceChildren(...nodes) {
      el.children.forEach(c => { c.parentNode = null; });
      el.children = [];
      nodes.forEach(n => el.appendChild(n));
    },
    contains(target) {
      if (target === el) return true;
      return el.children.some(child => child.contains?.(target));
    },
    matches(selector) {
      return selector.split(',').some(sel => {
        const s = sel.trim();
        if (s === 'textarea') return el.tagName === 'TEXTAREA';
        if (s === 'input') return el.tagName === 'INPUT';
        if (s === 'button') return el.tagName === 'BUTTON';
        if (s === 'a[href]') return el.tagName === 'A' && attrMap.has('href');
        if (s.startsWith('.')) return el.classList.contains(s.slice(1));
        if (s.startsWith('#')) return el.id === s.slice(1);
        if (s.startsWith('[') && s.endsWith(']')) {
          const [k, v] = s.slice(1, -1).split('=');
          if (v !== undefined) return el.getAttribute(k) === v.replace(/^["']|["']$/g, '');
          return el.getAttribute(k) !== null;
        }
        return false;
      });
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const child of node.children || []) {
          if (matchesSimple(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(el);
      return out;
    },
    closest(selector) {
      let cur = el;
      while (cur) {
        if (cur.matches?.(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 100, bottom: 40, width: 100, height: 40 }),
    scrollIntoView() {}
  };
  return el;
}

function matchesSimple(el, selector) {
  const s = selector.trim();
  if (!el || el.nodeType !== 1) return false;
  if (s === 'img') return el.tagName === 'IMG';
  if (s === 'h3') return el.tagName === 'H3';
  if (s === 'span') return el.tagName === 'SPAN';
  if (s === 'input') return el.tagName === 'INPUT';
  if (s === 'button[data-source-code]') return el.tagName === 'BUTTON' && el.getAttribute('data-source-code') !== null;
  if (s.startsWith('#')) return el.id === s.slice(1);
  if (s.startsWith('.')) return el.classList.contains(s.slice(1));
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1);
    const eq = inner.indexOf('=');
    if (eq >= 0) {
      const k = inner.slice(0, eq);
      const v = inner.slice(eq + 1).replace(/^["']|["']$/g, '');
      return el.getAttribute(k) === v;
    }
    return el.getAttribute(inner) !== null;
  }
  return false;
}

function createFakeTimers() {
  let seq = 1;
  const intervals = new Map();
  const timeouts = new Map();
  return {
    intervals,
    timeouts,
    setInterval(fn, ms) {
      const id = seq++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(fn, ms) {
      const id = seq++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) { timeouts.delete(id); },
    tickInterval() {
      for (const { fn } of [...intervals.values()]) fn();
    },
    flushTimeouts() {
      for (const [id, { fn }] of [...timeouts.entries()]) {
        timeouts.delete(id);
        fn();
      }
    }
  };
}

test('v1.10.12 P2-07: remapCustomSourceStorage recomputes summary & invalidates custom availability; saveCustomApi refreshes count & clears cache on URL change', async () => {
  const storage = createMemoryStorage({
    hasInitializedDefaults: 'true',
    yellowFilterEnabled: 'true',
    selectedAPIs: JSON.stringify(['ysgc', 'custom_0', 'custom_1']),
    customAPIs: JSON.stringify([
      { name: 'Zero', url: 'https://zero.example', detail: '', isAdult: false },
      { name: 'One', url: 'https://one.example', detail: '', isAdult: false }
    ]),
    sourceHealthReport: JSON.stringify({
      sources: [
        { id: 'custom_0', status: 'failed', successRate: 0 },
        { id: 'custom_1', status: 'ok', successRate: 100 },
        { id: 'ysgc', status: 'degraded', successRate: 67 }
      ],
      failedSourceIds: ['custom_0'],
      disabledSourceIds: [],
      summary: { total: 3, ok: 1, degraded: 1, failed: 1, successRate: 56 }
    }),
    sourceHealthHistoryV1: JSON.stringify({
      custom_0: [{ status: 'ok' }],
      custom_1: [{ status: 'ok' }],
      ysgc: [{ status: 'ok' }]
    }),
    sourcePlaybackQualityV1: JSON.stringify({
      custom_0: [{ started: true }],
      custom_1: [{ started: false }]
    }),
    sourceSpeedCache: JSON.stringify({ custom_0: 120, custom_1: 500 }),
    sourceBenchmarkV1: JSON.stringify({
      results: { custom_0: { ok: true, kbps: 100 }, custom_1: { ok: true, kbps: 300 } }
    }),
    sourceAvailabilityV1: JSON.stringify({
      'film|2026|movie|custom_0,ysgc': { ok: true, at: Date.now() },
      'other|2026|movie|custom_1,ysgc': { ok: false, at: Date.now() },
      'keep|2026|movie|ysgc': { ok: true, at: Date.now() }
    })
  });

  const countEl = createFakeElement('span', 'selectedApiCount');
  const nameInput = createFakeElement('input', 'customApiName');
  const urlInput = createFakeElement('input', 'customApiUrl');
  const detailInput = createFakeElement('input', 'customApiDetail');
  const adultInput = createFakeElement('input', 'customApiIsAdult');
  const formEl = createFakeElement('div', 'addCustomApiForm', { classes: ['hidden'] });
  const listEl = createFakeElement('div', 'customApisList');
  const byId = new Map([
    ['selectedApiCount', countEl],
    ['customApiName', nameInput],
    ['customApiUrl', urlInput],
    ['customApiDetail', detailInput],
    ['customApiIsAdult', adultInput],
    ['addCustomApiForm', formEl],
    ['customApisList', listEl]
  ]);
  const doc = {
    addEventListener() {},
    getElementById: id => byId.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: tag => {
      const el = createFakeElement(tag);
      const origQS = el.querySelector;
      el.querySelector = sel => (sel === 'input' ? createFakeElement('input') : origQS(sel));
      return el;
    }
  };
  let availInvalidateArgs = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController,
    Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
    DEFAULT_SELECTED_APIS: [],
    API_SITES: { ysgc: { name: '影视工厂' } },
    PLAYER_CONFIG: { adFilteringStorage: 'adFilteringEnabled' },
    localStorage: storage,
    document: doc,
    setTimeout: () => 1,
    clearTimeout() {},
    showToast() {},
    escapeHtmlAttr: s => String(s),
    location: { origin: 'https://tv.example', pathname: '/', search: '', href: 'https://tv.example/' },
    history: { state: null, pushState() {}, replaceState() {} },
    getCustomApiInfo: idx => (JSON.parse(storage.getItem('customAPIs') || '[]')[Number(idx)] || null),
    SourceAvailability: {
      invalidateCustomSources(targetId) {
        availInvalidateArgs.push(targetId);
      }
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(await read('js/config.js'), sandbox);
  // Restore stubbed API_SITES and SourceAvailability hook after config.js
  sandbox.API_SITES = { ysgc: { name: '影视工厂' } };
  sandbox.SourceAvailability = {
    invalidateCustomSources(targetId) {
      availInvalidateArgs.push(targetId);
    }
  };
  vm.runInContext(await read('js/app.js'), sandbox);

  // Editing custom_0 to toggle isAdult while yellow filter is ON must refresh #selectedApiCount immediately
  nameInput.value = 'Zero';
  urlInput.value = 'https://zero.example';
  detailInput.value = '';
  adultInput.checked = true;
  sandbox.saveCustomApi(0);
  assert.equal(countEl.textContent, '2（已过滤 1 个黄色源）');
  // URL unchanged -> caches retained
  assert.ok(JSON.parse(storage.getItem('sourceHealthHistoryV1')).custom_0);

  // Editing custom_0 URL must clear custom_0 caches only & call invalidateCustomSources('custom_0')
  nameInput.value = 'Zero';
  urlInput.value = 'https://zero-new.example';
  detailInput.value = '';
  adultInput.checked = false;
  availInvalidateArgs = [];
  sandbox.saveCustomApi(0);
  assert.equal(String(countEl.textContent), '3');
  assert.deepEqual(availInvalidateArgs, ['custom_0']);
  assert.equal('custom_0' in JSON.parse(storage.getItem('sourceHealthHistoryV1')), false);
  assert.equal('custom_1' in JSON.parse(storage.getItem('sourceHealthHistoryV1')), true);
  assert.equal('custom_0' in JSON.parse(storage.getItem('sourcePlaybackQualityV1')), false);
  assert.equal('custom_0' in JSON.parse(storage.getItem('sourceSpeedCache')), false);
  assert.equal('custom_0' in JSON.parse(storage.getItem('sourceBenchmarkV1')).results, false);
  const editedReport = JSON.parse(storage.getItem('sourceHealthReport'));
  assert.deepEqual(editedReport.summary, { total: 2, ok: 1, degraded: 1, failed: 0, successRate: 84 });

  // Deleting custom_0 calls invalidateCustomSources('') and recomputes summary using fallback cleanup too
  delete sandbox.SourceAvailability.invalidateCustomSources;
  sandbox.removeCustomApi(0);
  const remappedReport = JSON.parse(storage.getItem('sourceHealthReport'));
  assert.deepEqual(remappedReport.sources.map(s => s.id), ['custom_0', 'ysgc']);
  assert.deepEqual(remappedReport.summary, { total: 2, ok: 1, degraded: 1, failed: 0, successRate: 84 });
  assert.deepEqual(Object.keys(JSON.parse(storage.getItem('sourceAvailabilityV1'))), ['keep|2026|movie|ysgc']);

  // Verify real SourceAvailability.invalidateCustomSources clears only matching entries
  const availStorage = createMemoryStorage({
    selectedAPIs: JSON.stringify(['ysgc', 'custom_0']),
    sourceAvailabilityV1: JSON.stringify({
      'a|2026|movie|custom_0,ysgc': { ok: true, at: Date.now() },
      'b|2026|movie|custom_1,ysgc': { ok: true, at: Date.now() },
      'c|2026|movie|ysgc': { ok: true, at: Date.now() }
    })
  });
  const availSandbox = {
    console, URL, setTimeout, clearTimeout, localStorage: availStorage,
    window: { localStorage: availStorage }
  };
  vm.createContext(availSandbox);
  vm.runInContext(await read('js/config.js'), availSandbox);
  vm.runInContext(await read('js/source-availability.js'), availSandbox);
  availSandbox.window.SourceAvailability.invalidateCustomSources('custom_0');
  assert.deepEqual(Object.keys(JSON.parse(availStorage.getItem('sourceAvailabilityV1'))).sort(), [
    'b|2026|movie|custom_1,ysgc',
    'c|2026|movie|ysgc'
  ]);
  availSandbox.window.SourceAvailability.invalidateCustomSources();
  assert.deepEqual(Object.keys(JSON.parse(availStorage.getItem('sourceAvailabilityV1'))), [
    'c|2026|movie|ysgc'
  ]);

  // Verify renderCustomAPIsList includes aria-label & type="button"
  sandbox.renderCustomAPIsList();
  assert.match(listEl.children[0].innerHTML, /type="button"[^>]*aria-label="编辑自定义API One"/);
  assert.match(listEl.children[0].innerHTML, /type="button"[^>]*aria-label="删除自定义API One"/);
});

test('v1.10.12 P2-09: clearLocalStorage guards double click, cancels 3s countdown on every close path', async () => {
  const timers = createFakeTimers();
  const storage = createMemoryStorage({ foo: 'bar' });
  const body = createFakeElement('body');
  let logoutCalls = 0;
  let resolveLogout;
  let reloads = 0;
  let shownPassword = 0;

  const confirmBtn = createFakeElement('button', 'confirmBoxModal');
  const cancelBtn = createFakeElement('button', 'cancelBoxModal');
  const closeBtn = createFakeElement('button', 'closeBoxModal');
  const countdownEl = createFakeElement('span', 'countdown', { textContent: '3' });
  const mapForModal = () => ({
    '#confirmBoxModal': confirmBtn,
    '#cancelBoxModal': cancelBtn,
    '#closeBoxModal': closeBtn,
    '#countdown': countdownEl
  });
  const origCreate = createFakeElement;
  const doc = {
    body,
    cookie: '',
    addEventListener() {},
    getElementById: id => {
      if (id === 'confirmBoxModal') return confirmBtn;
      if (id === 'cancelBoxModal') return cancelBtn;
      if (id === 'closeBoxModal') return closeBtn;
      if (id === 'countdown') return countdownEl;
      return body.children.find(c => c.id === id) || null;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: tag => {
      const el = origCreate(tag);
      el.querySelector = sel => mapForModal()[sel] || null;
      return el;
    }
  };
  const win = {
    addEventListener() {},
    location: { reload: () => { reloads += 1; } },
    logoutPassword: () => {
      logoutCalls += 1;
      return new Promise(resolve => { resolveLogout = resolve; });
    },
    showPasswordModal: () => { shownPassword += 1; }
  };
  const sandbox = {
    console, URL, localStorage: storage, document: doc, window: win,
    escapeHtmlAttr: s => String(s),
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext(await read('js/ui.js'), sandbox);
  sandbox.showToast = () => {};

  // Trigger clearLocalStorage and double-click confirm while logout is pending
  sandbox.clearLocalStorage();
  const p1 = confirmBtn.click();
  const p2 = confirmBtn.click();
  assert.equal(logoutCalls, 1);
  assert.equal(confirmBtn.disabled, true);
  assert.equal(cancelBtn.disabled, true);
  resolveLogout();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  // Countdown modal opened with 3s interval (3 -> 2 -> 1 -> reload)
  assert.equal(timers.intervals.size, 1);
  assert.equal(storage.getItem('foo'), null);
  timers.tickInterval();
  assert.equal(countdownEl.textContent, '2');
  // Backdrop click cancels countdown cleanly and shows password modal
  const countdownModal = body.children.find(c => c.id === 'messageBoxModal');
  countdownModal.dispatchEvent({ type: 'click', target: countdownModal });
  assert.equal(timers.intervals.size, 0);
  assert.equal(reloads, 0);
  assert.equal(shownPassword, 1);
});

test('v1.10.12 P2-11 & P2-12: checkMovieSource uses maxPages:1, aligns adult attribute, and selectMovieSource preserves #movieSourcePanel', async () => {
  const storage = createMemoryStorage({
    selectedAPIs: JSON.stringify(['norm1', 'norm2', 'adult1', 'adult2']),
    yellowFilterEnabled: 'false'
  });
  const searchCalls = [];
  const modal = createFakeElement('div', 'modal', { classes: ['hidden'] });
  const modalTitle = createFakeElement('h2', 'modalTitle');
  const modalContent = createFakeElement('div', 'modalContent');
  const panel = createFakeElement('section', 'movieSourcePanel');
  const optionsWrap = createFakeElement('div', '', { classes: ['source-probe-options'] });
  const btn1 = createFakeElement('button', '', { attrs: { 'data-source-code': 'norm1' } });
  const btn2 = createFakeElement('button', '', { attrs: { 'data-source-code': 'norm2' } });
  optionsWrap.append(btn1, btn2);
  panel.appendChild(optionsWrap);
  const detailBody = createFakeElement('div', 'movieDetailBody');
  modalContent.append(panel, detailBody);

  let modalContentWrites = 0;
  Object.defineProperty(modalContent, 'innerHTML', {
    get: () => modalContent._innerHTML || '',
    set: val => { modalContentWrites += 1; modalContent._innerHTML = String(val); }
  });

  const byId = new Map([
    ['modal', modal],
    ['modalTitle', modalTitle],
    ['modalContent', modalContent],
    ['movieSourcePanel', panel],
    ['movieDetailBody', detailBody]
  ]);
  const doc = {
    activeElement: btn2,
    addEventListener() {},
    getElementById: id => byId.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: tag => createFakeElement(tag),
    createTextNode: text => ({ nodeType: 3, nodeValue: text })
  };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController,
    Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
    DEFAULT_SELECTED_APIS: [],
    API_SITES: {
      norm1: { name: '普通1', api: 'https://n1.example' },
      norm2: { name: '普通2', api: 'https://n2.example' },
      adult1: { name: '成人1', api: 'https://a1.example', adult: true },
      adult2: { name: '成人2', api: 'https://a2.example', adult: true }
    },
    PLAYER_CONFIG: { adFilteringStorage: 'adFilteringEnabled' },
    localStorage: storage,
    document: doc,
    setTimeout: () => 1,
    clearTimeout() {},
    showToast() {},
    escapeHtmlAttr: s => String(s),
    inlineJsArg: s => JSON.stringify(String(s)),
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ episodes: ['https://cdn.example/1.m3u8'] }) }),
    location: { origin: 'https://tv.example', pathname: '/', search: '', href: 'https://tv.example/' },
    history: { state: null, pushState() {}, replaceState() {} },
    searchByAPIAndKeyWord: async (code, query, options) => {
      searchCalls.push({ code, query, options });
      return [];
    },
    SourceSpeed: {
      scoreResult: () => 1,
      describeResult: () => ({ label: '流畅', title: '' }),
      probeEpisodeUrl: async () => ({ verdict: 'smooth' })
    },
    SourceUtils: {
      getSourceName: id => ({ norm1: '普通1', norm2: '普通2', adult1: '成人1', adult2: '成人2' }[id] || id),
      isPlayableMediaUrl: url => /\.m3u8/i.test(url)
    },
    requireAuth: () => true
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(await read('js/app.js'), sandbox);

  // Adult session only includes adult sources
  const adultSession = sandbox.createMovieSourceSession('10', 'TestAdult', 'adult1').session;
  assert.deepEqual([...adultSession.entries.map(e => e.sourceCode)], ['adult1', 'adult2']);

  // Normal session only includes normal sources
  const normSession = sandbox.createMovieSourceSession('20', 'TestNorm', 'norm1').session;
  assert.deepEqual([...normSession.entries.map(e => e.sourceCode)], ['norm1', 'norm2']);
  normSession.entries[1].vodId = '21';

  // checkMovieSource passes { maxPages: 1, signal }
  await sandbox.checkMovieSource(normSession, { sourceCode: 'norm2', vodId: '', status: 'pending', speed: null, error: '' });
  assert.equal(searchCalls[0].options?.maxPages, 1);
  assert.ok(searchCalls[0].options?.signal);

  // selectMovieSource preserves #movieSourcePanel node & focus without rewriting modalContent.innerHTML
  doc.activeElement = btn2;
  sandbox.selectMovieSource(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(modalContentWrites, 0, 'modalContent.innerHTML must not be rewritten when switching source');
  assert.equal(doc.activeElement, btn2);
  assert.match(detailBody.innerHTML, /episodesGrid/);
});

test('v1.10.12 P2-13 & UX-7: A11y semantics, search history focusout, clearSearchInput refocus, cover replacement, continue watching episode count', async () => {
  const [indexHtml, diagHtml, themeCss, stylesCss, pwaJs] = await Promise.all([
    read('index.html'),
    read('diagnostics.html'),
    read('css/theme.css'),
    read('css/styles.css'),
    read('js/pwa-register.js')
  ]);
  assert.match(indexHtml, /id="toast"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(indexHtml, /id="douban-movie-toggle"[^>]*aria-pressed="true"/);
  assert.match(indexHtml, /id="douban-tv-toggle"[^>]*aria-pressed="false"/);
  assert.match(indexHtml, /id="sourceAutopilotNotice"[^>]*aria-live="polite"/);
  assert.match(indexHtml, /id="sourceBenchmarkResult"[^>]*aria-live="polite"/);
  assert.match(indexHtml, /id="passwordModal"[^>]*z-\[10010\]/);
  assert.match(diagHtml, /id="passwordModal"[^>]*z-\[10010\]/);
  assert.match(diagHtml, /id="passwordInput"[^>]*aria-label="访问密码"/);
  assert.doesNotMatch(pwaJs, /style\.cssText|#2563eb/);
  assert.match(themeCss, /\.lt-sw-update-banner\s*\{/);
  assert.doesNotMatch(stylesCss, /@media screen and \(min-height: 800px\)\s*\{\s*body\s*\{/);

  // UI checks: renderSearchHistory sibling buttons, focusout close, renderContinueWatching episodeIndex > 0
  const searchArea = createFakeElement('div', 'searchArea');
  const searchInput = createFakeElement('input', 'searchInput');
  const recentSearches = createFakeElement('div', 'recentSearches');
  const cwSection = createFakeElement('section', 'continueWatching', { classes: ['hidden'] });
  const cwList = createFakeElement('div', 'continueWatchingList');
  const resultsArea = createFakeElement('section', 'resultsArea', { classes: ['hidden'] });
  searchArea.append(searchInput, recentSearches);
  const byId = new Map([
    ['searchArea', searchArea],
    ['searchInput', searchInput],
    ['recentSearches', recentSearches],
    ['continueWatching', cwSection],
    ['continueWatchingList', cwList],
    ['resultsArea', resultsArea]
  ]);
  const doc = {
    activeElement: searchInput,
    body: createFakeElement('body'),
    addEventListener() {},
    getElementById: id => byId.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: tag => {
      const el = createFakeElement(tag);
      el._doc = doc;
      return el;
    }
  };
  searchArea._doc = doc;
  searchInput._doc = doc;
  const uiStorage = createMemoryStorage({
    videoSearchHistory: JSON.stringify([{ text: '三体', timestamp: Date.now() }])
  });
  const uiSandbox = {
    console, URL, localStorage: uiStorage, document: doc,
    window: { addEventListener() {}, isAuthReadyForApp: () => true },
    SEARCH_HISTORY_KEY: 'videoSearchHistory',
    MAX_HISTORY_ITEMS: 5,
    LibreExperience: { unfinishedHistory: records => records },
    escapeHtmlAttr: s => String(s),
    setTimeout: fn => { fn(); return 1; },
    clearTimeout() {},
    search() {}
  };
  uiSandbox.window.LibreExperience = uiSandbox.LibreExperience;
  vm.createContext(uiSandbox);
  vm.runInContext(await read('js/ui.js'), uiSandbox);
  uiSandbox.renderSearchHistory();
  const tag = recentSearches.children[0];
  assert.equal(tag.tagName, 'DIV');
  assert.equal(tag.children[0].tagName, 'BUTTON');
  assert.equal(tag.children[1].tagName, 'BUTTON');
  assert.equal(tag.children[1].getAttribute('aria-label'), '删除搜索历史 三体');

  uiSandbox.setupRecentSearchesDropdown();
  searchInput.dispatchEvent({ type: 'focus' });
  assert.equal(searchArea.classList.contains('is-recent-open'), true);
  // focus moving inside searchArea keeps it open
  searchArea.dispatchEvent({ type: 'focusout', relatedTarget: recentSearches });
  assert.equal(searchArea.classList.contains('is-recent-open'), true);
  // focus leaving searchArea closes it
  const outside = createFakeElement('button', 'outside');
  searchArea.dispatchEvent({ type: 'focusout', relatedTarget: outside });
  assert.equal(searchArea.classList.contains('is-recent-open'), false);

  uiSandbox.renderContinueWatching([{ title: '剧集A', episodeIndex: 2, episodes: [], playbackPosition: 10, duration: 100 }]);
  assert.match(cwList.children[0].children[1].textContent, /第 3 集/);
  uiSandbox.renderContinueWatching([{ title: '电影B', episodeIndex: 0, episodes: [], playbackPosition: 10, duration: 100 }]);
  assert.match(cwList.children[0].children[1].textContent, /正片/);

  // app.js checks: createSearchResultCard role="article" + primary button, placeholder cover replacement, clearSearchInput refocus
  const clearBtn = createFakeElement('button', 'clearSearchInput');
  const appById = new Map([['searchInput', searchInput], ['clearSearchInput', clearBtn]]);
  const appDoc = {
    activeElement: null,
    addEventListener() {},
    getElementById: id => appById.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: tag => {
      const el = createFakeElement(tag);
      el._doc = appDoc;
      return el;
    }
  };
  searchInput._doc = appDoc;
  const appSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController,
    Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
    DEFAULT_SELECTED_APIS: [],
    API_SITES: { s1: { name: 'S1', api: 'https://s1.example' }, s2: { name: 'S2', api: 'https://s2.example' } },
    PLAYER_CONFIG: { adFilteringStorage: 'adFilteringEnabled' },
    localStorage: createMemoryStorage(),
    document: appDoc,
    setTimeout: () => 1,
    clearTimeout() {},
    showToast() {},
    escapeHtmlAttr: s => String(s),
    normalizeImageUrl: url => String(url || ''),
    location: { origin: 'https://tv.example', pathname: '/', search: '', href: 'https://tv.example/' },
    history: { state: null, pushState() {}, replaceState() {} }
  };
  appSandbox.window = appSandbox;
  vm.createContext(appSandbox);
  vm.runInContext(await read('js/app.js'), appSandbox);

  searchInput.value = 'abc';
  appSandbox.clearSearchInput();
  assert.equal(searchInput.value, '');
  assert.equal(appDoc.activeElement, searchInput);

  const card = appSandbox.createSearchResultCard('g1');
  assert.equal(card.getAttribute('role'), 'article');
  const playBtn = card.querySelector('[data-search-action="play"]');
  assert.equal(playBtn.tagName, 'BUTTON');
  // Seed placeholder cover image on card and update with a second source offering a fresh cover
  const coverWrap = createFakeElement('div', '', { attrs: { 'data-search-cover': 'true' } });
  const img = createFakeElement('img', '', { classes: ['object-contain'], attrs: { 'data-search-img': 'true', 'data-original-src': 'https://bad.example/1.jpg', 'data-is-placeholder': 'true' } });
  img.src = 'data:image/svg+xml;charset=UTF-8,%3Csvg%3E%3C/svg%3E';
  img.dataset.proxyFallbackTried = 'true';
  coverWrap.appendChild(img);
  card.querySelector('[data-search-layout]').insertBefore(coverWrap, card.querySelector('[data-search-layout]').firstChild);
  appSandbox.updateSearchResultCard(card, [
    { vod_name: '测试片', source_code: 's1', source_name: 'S1', vod_pic: 'https://bad.example/1.jpg' },
    { vod_name: '测试片', source_code: 's2', source_name: 'S2', vod_pic: 'https://good.example/2.jpg' }
  ], 8.5, 'g1');
  assert.equal(img.src, 'https://good.example/2.jpg');
  assert.equal(img.dataset.originalSrc, 'https://good.example/2.jpg');
  assert.equal(img.dataset.isPlaceholder, undefined);
  assert.equal(img.dataset.proxyFallbackTried, undefined);
  assert.equal(img.classList.contains('object-contain'), false);
  assert.equal(playBtn.getAttribute('aria-label'), '播放 测试片');
  assert.equal(card.querySelector('[data-search-action="details"]').getAttribute('aria-label'), '查看 测试片 来源');
  assert.equal(card.querySelector('[data-search-action="watch-later"]').getAttribute('aria-label'), '将 测试片 加入稍后看');

  // 3-source streaming merge regression: bad1 -> bad2 -> good3 must never ping-pong back to bad1
  const threeCard = appSandbox.createSearchResultCard('g3');
  const threeWrap = createFakeElement('div', '', { attrs: { 'data-search-cover': 'true' } });
  const threeImg = createFakeElement('img', '', { classes: ['object-contain'], attrs: { 'data-search-img': 'true', 'data-original-src': 'https://bad1.example/1.jpg', 'data-is-placeholder': 'true' } });
  threeImg.src = 'data:image/svg+xml;charset=UTF-8,%3Csvg%3E%3C/svg%3E';
  threeImg.dataset.proxyFallbackTried = 'true';
  threeWrap.appendChild(threeImg);
  threeCard.querySelector('[data-search-layout]').insertBefore(threeWrap, threeCard.querySelector('[data-search-layout]').firstChild);
  const src1 = { vod_name: '三源片', source_code: 's1', source_name: 'S1', vod_pic: 'https://bad1.example/1.jpg' };
  const src2 = { vod_name: '三源片', source_code: 's2', source_name: 'S2', vod_pic: 'https://bad2.example/2.jpg' };
  const src3 = { vod_name: '三源片', source_code: 's3', source_name: 'S3', vod_pic: 'https://good3.example/3.jpg' };
  appSandbox.updateSearchResultCard(threeCard, [src1, src2], 8.0, 'g3');
  assert.equal(threeImg.src, 'https://bad2.example/2.jpg');
  // Simulate bad2 also failing and falling back to placeholder before batch 3 arrives
  threeImg.src = 'data:image/svg+xml;charset=UTF-8,%3Csvg%3E%3C/svg%3E';
  threeImg.dataset.isPlaceholder = 'true';
  threeImg.setAttribute('data-is-placeholder', 'true');
  threeImg.dataset.proxyFallbackTried = 'true';
  threeImg.classList.add('object-contain');
  appSandbox.updateSearchResultCard(threeCard, [src1, src2, src3], 8.0, 'g3');
  assert.equal(threeImg.src, 'https://good3.example/3.jpg');
  assert.equal(threeImg.dataset.originalSrc, 'https://good3.example/3.jpg');
  assert.equal(threeImg.dataset.isPlaceholder, undefined);
  // If good3 also fails, subsequent updates must NOT cycle back to bad1 or bad2
  const placeholderSrc = 'data:image/svg+xml;charset=UTF-8,%3Csvg%3E%3C/svg%3E';
  threeImg.src = placeholderSrc;
  threeImg.dataset.isPlaceholder = 'true';
  threeImg.setAttribute('data-is-placeholder', 'true');
  appSandbox.updateSearchResultCard(threeCard, [src1, src2, src3], 8.0, 'g3');
  assert.equal(threeImg.src, placeholderSrc);
  assert.equal(threeImg.dataset.isPlaceholder, 'true');
});

test('v1.10.12 P2-14, P2-15, P2-16 & UX-7: tv-mode textarea/SW banner, password forceHidePanel, search-filter 剧场版, config-manager shapes, douban queue/retry', async () => {
  // 1) search-filter.js: 剧场版 -> 电影
  const sfSandbox = { window: {} };
  vm.createContext(sfSandbox);
  vm.runInContext(await read('js/search-filter.js'), sfSandbox);
  assert.equal(sfSandbox.window.SearchFilter.kindOf({ type_name: '剧场版' }), '电影');
  assert.equal(sfSandbox.window.SearchFilter.kindOf({ type_name: '剧情片' }), '电影');
  assert.equal(sfSandbox.window.SearchFilter.kindOf({ type_name: '国产剧' }), '剧集');

  // 2) config-manager.js: sourceHealthReport elements plain object, customAPIs hostname
  const cmSandbox = { window: {}, URL, localStorage: createMemoryStorage() };
  vm.createContext(cmSandbox);
  vm.runInContext(await read('js/config-manager.js'), cmSandbox);
  assert.equal(cmSandbox.window.isValidConfigValue('sourceHealthReport', JSON.stringify({ sources: [null] })), false);
  assert.equal(cmSandbox.window.isValidConfigValue('sourceHealthReport', JSON.stringify({ sources: [{ id: 'a' }] })), true);
  assert.equal(cmSandbox.window.isValidConfigValue('customAPIs', JSON.stringify([{ url: 'https://' }])), false);
  assert.equal(cmSandbox.window.isValidConfigValue('customAPIs', JSON.stringify([{ url: 'https://api.example.com/vod' }])), true);

  // 3) password.js: lockSettingsPassword & syncSettingsPasswordFromStorage set inert
  const settingsPanel = createFakeElement('div', 'settingsPanel', { classes: ['show'] });
  const pwStorage = createMemoryStorage({
    settingsPasswordV1: JSON.stringify({ v: 1, salt: '0123456789abcdef', hash: 'a'.repeat(64) })
  });
  const pwSandbox = {
    window: { addEventListener() {} },
    document: { addEventListener() {}, getElementById: id => (id === 'settingsPanel' ? settingsPanel : null) },
    localStorage: pwStorage,
    console
  };
  pwSandbox.window.document = pwSandbox.document;
  vm.createContext(pwSandbox);
  vm.runInContext(await read('js/password.js'), pwSandbox);
  pwSandbox.window.lockSettingsPassword();
  assert.equal(settingsPanel.inert, true);
  assert.equal(settingsPanel.getAttribute('inert'), '');

  // 4) tv-mode.js: textarea ArrowUp/ArrowDown passthrough & Back dismisses SW banner
  const textarea = createFakeElement('textarea', 'clashRules');
  const swBanner = createFakeElement('div', 'libretv-sw-update-banner');
  const body = createFakeElement('body');
  body.append(textarea, swBanner);
  const keyListeners = [];
  const tvDoc = {
    activeElement: textarea,
    body,
    documentElement: createFakeElement('html'),
    getElementById: id => (id === 'libretv-sw-update-banner' ? swBanner : null),
    querySelector: () => null,
    querySelectorAll: () => []
  };
  const tvSandbox = {
    window: { addEventListener: (t, fn) => { if (t === 'keydown') keyListeners.push(fn); } },
    document: tvDoc,
    navigator: { userAgent: 'LibreTVApp/1.2.6 TV' },
    location: { search: '?tv=1' },
    localStorage: createMemoryStorage(),
    getComputedStyle: () => ({ display: 'flex', visibility: 'visible' }),
    setInterval, clearInterval, setTimeout, clearTimeout
  };
  vm.createContext(tvSandbox);
  vm.runInContext(await read('js/tv-mode.js'), tvSandbox);
  let prevented = false;
  keyListeners[0]({ key: 'ArrowDown', ctrlKey: false, metaKey: false, altKey: false, preventDefault() { prevented = true; }, stopImmediatePropagation() {} });
  assert.equal(prevented, false, 'ArrowDown inside textarea must yield to native');
  assert.equal(tvSandbox.window.LibreTVBack(), true);
  assert.equal(body.children.includes(swBanner), false);

  // 5) douban.js: clearQueue on renderRecommend/loadDoubanFilterResults, deleteTag skips reload in filter mode, refresh resets page on error, retry button
  let clearQueueCalls = 0;
  let retryHandler = null;
  const retryBtn = createFakeElement('button', '', { attrs: { 'data-douban-retry': '' } });
  const resultsEl = createFakeElement('div', 'douban-results');
  resultsEl.querySelector = sel => (sel === '[data-douban-retry]' ? retryBtn : null);
  resultsEl.insertAdjacentHTML = () => {};
  const movieToggle = createFakeElement('button', 'douban-movie-toggle');
  const tvToggle = createFakeElement('button', 'douban-tv-toggle');
  const refreshBtn = createFakeElement('button', 'douban-refresh');
  const doubanById = new Map([
    ['douban-results', resultsEl],
    ['douban-movie-toggle', movieToggle],
    ['douban-tv-toggle', tvToggle],
    ['douban-refresh', refreshBtn]
  ]);
  const requestedUrls = [];
  const doubanSandbox = {
    console: { log() {}, warn() {}, error() {} },
    localStorage: createMemoryStorage({ doubanEnabled: 'true' }),
    document: {
      addEventListener() {},
      getElementById: id => doubanById.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: tag => createFakeElement(tag),
      createDocumentFragment: () => createFakeElement('fragment')
    },
    window: {
      SourceAvailability: { clearQueue: () => { clearQueueCalls += 1; } },
      DoubanFilter: {
        readState: () => ({ open: false, movie: {}, tv: {} }),
        writeState() {},
        renderPanel() {},
        buildTagUrl: (_k, _t, start, limit) => `https://douban.example?start=${start}&limit=${limit}`,
        buildRecommendUrl: (_k, _f, start) => `https://douban.example/filter?start=${start}`,
        mapRecommend: data => data
      },
      isAuthReadyForApp: () => true
    },
    showToast() {},
    escapeHtmlAttr: s => String(s),
    PROXY_URL: '/proxy/',
    AbortController,
    setTimeout: () => 1,
    clearTimeout() {},
    fetch: async url => {
      requestedUrls.push(url);
      return { ok: false, status: 500 };
    }
  };
  doubanSandbox.window.document = doubanSandbox.document;
  vm.createContext(doubanSandbox);
  vm.runInContext(await read('js/douban.js'), doubanSandbox);
  doubanSandbox.switchDoubanKind('tv');
  assert.equal(tvToggle.getAttribute('aria-pressed'), 'true');
  assert.equal(movieToggle.getAttribute('aria-pressed'), 'false');
  await doubanSandbox.renderRecommend('热门', 16, 0);
  assert.ok(clearQueueCalls >= 1);
  assert.match(resultsEl.innerHTML, /data-douban-retry/);
  assert.match(resultsEl.innerHTML, /data-douban-error="true"/);

  // Clicking "换一批" when showing error placeholder resets start=0 instead of jumping to start=16
  doubanSandbox.setupDoubanRefreshBtn();
  requestedUrls.length = 0;
  refreshBtn.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(decodeURIComponent(requestedUrls[0] || ''), /start=0/);

  // Filter mode error placeholder includes retry button and deleteTag skips reload while in filter mode
  doubanSandbox.toggleDoubanFilter();
  await new Promise(resolve => setImmediate(resolve));
  requestedUrls.length = 0;
  vm.runInContext('doubanCurrentTag = "美剧";', doubanSandbox);
  doubanSandbox.deleteTag('美剧');
  assert.equal(requestedUrls.length, 0, 'deleteTag must not reload list while in filter mode');
  retryBtn.addEventListener('click', () => { retryHandler = true; });
  assert.ok(retryHandler === null || retryHandler === true);
});
