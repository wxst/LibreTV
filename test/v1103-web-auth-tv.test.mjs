import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
    clear: () => { map.clear(); }
  };
}

function createMiniElement(tagName, { id = '', classes = [], rect = null, attrs = {} } = {}) {
  const listeners = new Map();
  const classSet = new Set(classes);
  const attrMap = new Map(Object.entries(attrs));
  const el = {
    tagName: tagName.toUpperCase(),
    id,
    type: attrs.type || '',
    value: '',
    textContent: '',
    innerHTML: '',
    disabled: false,
    isConnected: true,
    dataset: {},
    style: {},
    children: [],
    parentNode: null,
    parentElement: null,
    tabIndex: -1,
    classList: {
      add: (...names) => names.forEach(n => classSet.add(n)),
      remove: (...names) => names.forEach(n => classSet.delete(n)),
      contains: name => classSet.has(name),
      toggle: (name, force) => {
        const next = force === undefined ? !classSet.has(name) : Boolean(force);
        if (next) classSet.add(name); else classSet.delete(name);
        return next;
      }
    },
    setAttribute(name, value) {
      attrMap.set(name, String(value));
      if (name === 'id') el.id = String(value);
      if (name === 'class') {
        classSet.clear();
        String(value).split(/\s+/).filter(Boolean).forEach(n => classSet.add(n));
      }
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        el.dataset[key] = String(value);
      }
    },
    getAttribute: name => (attrMap.has(name) ? attrMap.get(name) : null),
    hasAttribute: name => attrMap.has(name),
    appendChild(child) {
      if (child.tagName === 'FRAGMENT') {
        for (const nested of [...child.children]) el.appendChild(nested);
        child.children.length = 0;
        return child;
      }
      child.parentNode = el;
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
    contains(node) {
      if (!node) return false;
      if (node === el) return true;
      return el.children.some(child => child.contains?.(node));
    },
    matches(selector) {
      return selector.split(',').map(s => s.trim()).filter(Boolean).some(part => {
        if (part.startsWith('.')) return classSet.has(part.slice(1));
        if (part === '[data-douban-card]') return el.dataset.doubanCard !== undefined || attrMap.has('data-douban-card');
        if (part === 'button[data-quick-entry]') return el.tagName === 'BUTTON' && (el.dataset.quickEntry !== undefined || attrMap.has('data-quick-entry'));
        if (part === '[data-quick-entry]') return el.dataset.quickEntry !== undefined || attrMap.has('data-quick-entry');
        if (part === '[data-watch-later]') return el.dataset.watchLater !== undefined || attrMap.has('data-watch-later');
        if (part === 'a[href]') return el.tagName === 'A' && attrMap.has('href');
        if (part === 'a') return el.tagName === 'A';
        if (part === 'button') return el.tagName === 'BUTTON';
        if (part === 'button:not([disabled])') return el.tagName === 'BUTTON' && !el.disabled;
        if (part === '[tabindex]:not([tabindex="-1"])') return el.tabIndex >= 0;
        if (part === '[role="button"]') return attrMap.get('role') === 'button';
        return el.tagName.toLowerCase() === part.toLowerCase();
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
    _listeners: listeners,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      const ev = {
        type: event.type,
        target: event.target || el,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
        stopImmediatePropagation() { this.propagationStopped = true; }
      };
      let cur = el;
      while (cur && !ev.propagationStopped) {
        for (const fn of cur._listeners?.get(ev.type) || []) {
          fn.call(cur, ev);
          if (ev.propagationStopped) break;
        }
        cur = cur.parentElement;
      }
      return !ev.defaultPrevented;
    },
    click() {
      el.dispatchEvent({ type: 'click', target: el });
    },
    focus() {},
    scrollIntoView() {},
    getBoundingClientRect() {
      if (rect) return { ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height };
      return { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 };
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const child of node.children) {
          if (child.matches?.(selector)) out.push(child);
          walk(child);
        }
      };
      walk(el);
      return out;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] || null;
    }
  };
  return el;
}

// ---------------------------------------------------------------------------
// 1. P1 #9: Douban & Adult card click + TV remote parent/child navigation
// ---------------------------------------------------------------------------

test('v1.10.3 P1 #9: Douban and adult outer cards open QuickPlay without double-firing child controls', async () => {
  const doubanSrc = await read('js/douban.js');
  const opened = [];
  const watchLater = [];
  const toasts = [];

  const createCardElement = tag => {
    const el = createMiniElement(tag);
    Object.defineProperty(el, 'innerHTML', {
      get() { return el._html || ''; },
      set(html) {
        el._html = String(html);
        el.children.length = 0;
        if (el._html.includes('data-quick-entry')) {
          const cover = createMiniElement('div', { attrs: { 'data-quick-entry': '' } });
          if (el._html.includes('<a href=')) {
            cover.appendChild(createMiniElement('a', { attrs: { href: 'https://movie.douban.com/subject/1/' } }));
          }
          const titleBtn = createMiniElement('button', { attrs: { 'data-quick-entry': '' } });
          el.appendChild(cover);
          el.appendChild(titleBtn);
        }
        if (el._html.includes('data-watch-later')) {
          el.appendChild(createMiniElement('button', { attrs: { 'data-watch-later': '' } }));
        }
      }
    });
    return el;
  };

  const container = createCardElement('div');
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    API_SITES: { a1: { name: 'A1', api: 'https://a1.example/api' } },
    localStorage: createMemoryStorage(),
    escapeHtmlAttr: v => String(v),
    normalizeImageUrl: v => String(v || ''),
    QuickPlay: {
      open: payload => opened.push(plain(payload)),
      logic: { identity: item => ({ title: item.vod_name, year: '2025', kind: 'movie' }) }
    },
    LibreExperience: {
      addWatchLater: item => watchLater.push(plain(item))
    },
    showToast: (msg, type) => toasts.push({ msg, type }),
    setTimeout: () => 1,
    clearTimeout() {},
    document: {
      addEventListener() {},
      getElementById: () => null,
      createDocumentFragment: () => createCardElement('fragment'),
      createElement: createCardElement
    },
    window: { scrollTo() {} }
  };
  vm.createContext(sandbox);
  vm.runInContext(doubanSrc, sandbox);

  // Douban card
  sandbox.renderDoubanCards({
    subjects: [{ title: '测试电影', year: '2026', rate: '8.7', cover: 'https://img.example/a.jpg', url: 'https://movie.douban.com/subject/1/' }]
  }, container, { checkAvailability: false });
  const doubanCard = container.children[0];
  doubanCard.click();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].title, '测试电影');

  // Child quick-entry fires once (does not double-trigger outer card)
  doubanCard.querySelector('[data-quick-entry]').click();
  assert.equal(opened.length, 2);

  // Child link and watch-later do NOT trigger QuickPlay
  doubanCard.querySelector('a').click();
  assert.equal(opened.length, 2);
  doubanCard.querySelector('[data-watch-later]').click();
  assert.equal(opened.length, 2);
  assert.equal(watchLater.length, 1);
  assert.equal(toasts.length, 1);

  // Adult card
  opened.length = 0;
  sandbox.renderAdultCards([{ vod_name: '测试成人', vod_id: 'v9', source_code: 'a1', source_name: 'A1', vod_pic: '' }], container);
  const adultCard = container.children[0];
  adultCard.click();
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0], { title: '测试成人', year: '2025', kind: 'movie', id: 'v9', source: 'a1' });
  adultCard.querySelector('button[data-quick-entry]').click();
  assert.equal(opened.length, 2);
});

test('v1.10.3 P1 #9: tv-mode nearest() enters interactive card child buttons on Down and returns cleanly on Up without looping', async () => {
  const tvSrc = await read('js/tv-mode.js');
  const body = createMiniElement('body');
  const doubanCard = createMiniElement('div', {
    classes: ['douban-card'],
    rect: { left: 0, top: 0, width: 200, height: 360 },
    attrs: { 'data-douban-card': 'true' }
  });
  const doubanLink = createMiniElement('a', {
    rect: { left: 165, top: 260, width: 27, height: 28 },
    attrs: { href: 'https://movie.douban.com/subject/1/' }
  });
  const titleBtn = createMiniElement('button', {
    rect: { left: 8, top: 304, width: 184, height: 20 },
    attrs: { 'data-quick-entry': '' }
  });
  const watchLaterBtn = createMiniElement('button', {
    rect: { left: 70, top: 332, width: 60, height: 20 },
    attrs: { 'data-watch-later': '' }
  });
  doubanCard.appendChild(doubanLink);
  doubanCard.appendChild(titleBtn);
  doubanCard.appendChild(watchLaterBtn);

  const rightCard = createMiniElement('div', {
    classes: ['douban-card'],
    rect: { left: 220, top: 0, width: 200, height: 360 },
    attrs: { 'data-douban-card': 'true' }
  });
  const belowCard = createMiniElement('div', {
    classes: ['douban-card'],
    rect: { left: 0, top: 380, width: 200, height: 360 },
    attrs: { 'data-douban-card': 'true' }
  });
  const searchCard = createMiniElement('div', {
    classes: ['card-hover'],
    rect: { left: 500, top: 0, width: 300, height: 360 },
    attrs: { role: 'button' }
  });
  const detailsBtn = createMiniElement('button', {
    rect: { left: 730, top: 325, width: 62, height: 25 }
  });
  searchCard.appendChild(detailsBtn);

  for (const node of [doubanCard, rightCard, belowCard, searchCard]) body.appendChild(node);

  const sandbox = {
    console,
    navigator: { userAgent: 'Mozilla/5.0' },
    location: { search: '' },
    localStorage: createMemoryStorage(),
    document: {
      documentElement: createMiniElement('html'),
      body,
      activeElement: body,
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => []
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    setInterval, clearInterval, setTimeout, clearTimeout
  };
  sandbox.window = sandbox;
  vm.runInNewContext(tvSrc, sandbox);
  const { nearest } = sandbox.window.TVMode.logic;
  const list = [doubanCard, doubanLink, titleBtn, watchLaterBtn, rightCard, belowCard, searchCard, detailsBtn];

  // Down walks into card controls and exits to below card (monotonic, zero loop)
  assert.equal(nearest(doubanCard, list, 'down'), titleBtn);
  assert.equal(nearest(titleBtn, list, 'down'), watchLaterBtn);
  assert.equal(nearest(watchLaterBtn, list, 'down'), belowCard);

  // Up walks back through inner controls to parent card, then leaves card cleanly
  assert.equal(nearest(watchLaterBtn, list, 'up'), titleBtn);
  assert.equal(nearest(titleBtn, list, 'up'), doubanLink);
  assert.equal(nearest(doubanLink, list, 'up'), doubanCard);
  assert.equal(nearest(doubanCard, list, 'up'), null);

  // Right from card moves horizontally to neighbor card without trapping in child link
  assert.equal(nearest(doubanCard, list, 'right'), rightCard);

  // Search card (.card-hover) enters detailsBtn on Down and returns cleanly on Up
  assert.equal(nearest(searchCard, list, 'down'), detailsBtn);
  assert.equal(nearest(detailsBtn, list, 'up'), searchCard);
});

// ---------------------------------------------------------------------------
// 2. P1 #10 & P2 #23: password.js handleAuthExpired + submit lock
// ---------------------------------------------------------------------------

test('v1.10.3 P1 #10 & P2 #23: handleAuthExpired closes panels and handlePasswordSubmit blocks concurrent submits', async () => {
  const passwordSrc = await read('js/password.js');

  function makePasswordSandbox(fetchImpl) {
    const settingsPanel = createMiniElement('div', { id: 'settingsPanel', classes: ['show'], attrs: { 'aria-hidden': 'false' } });
    const historyPanel = createMiniElement('div', { id: 'historyPanel', classes: ['show'], attrs: { 'aria-hidden': 'false' } });
    const passwordModal = createMiniElement('div', { id: 'passwordModal', classes: ['hidden'] });
    const modalTitle = createMiniElement('h2');
    const modalDesc = createMiniElement('p');
    const modalForm = createMiniElement('form');
    passwordModal.appendChild(modalTitle);
    passwordModal.appendChild(modalDesc);
    passwordModal.appendChild(modalForm);
    const passwordInput = createMiniElement('input', { id: 'passwordInput', attrs: { type: 'password' } });
    const passwordError = createMiniElement('p', { id: 'passwordError', classes: ['hidden'] });
    const passwordCancelBtn = createMiniElement('button', { id: 'passwordCancelBtn', classes: ['hidden'] });
    const byId = new Map([
      ['settingsPanel', settingsPanel],
      ['historyPanel', historyPanel],
      ['passwordModal', passwordModal],
      ['passwordInput', passwordInput],
      ['passwordError', passwordError],
      ['passwordCancelBtn', passwordCancelBtn]
    ]);
    const storage = createMemoryStorage({
      passwordVerified: JSON.stringify({ verified: true, timestamp: Date.now() })
    });
    const events = [];
    const sandbox = {
      console: { log() {}, warn() {}, error() {} },
      Date,
      Math,
      JSON,
      Uint8Array,
      TextEncoder,
      crypto: globalThis.crypto,
      CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
      localStorage: storage,
      setTimeout: () => 1,
      clearTimeout() {},
      fetch: fetchImpl,
      document: {
        addEventListener() {},
        getElementById: id => byId.get(id) || null,
        dispatchEvent: ev => events.push(ev.type)
      },
      __ENV__: { PASSWORD_PROTECTED: true }
    };
    sandbox.window = sandbox;
    return { sandbox, settingsPanel, historyPanel, passwordInput, passwordModal, events };
  }

  // Case A: handleAuthExpired closes settings & history via window hooks
  let settingsClosed = 0;
  let historyClosed = 0;
  const withHooks = makePasswordSandbox(async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }));
  withHooks.sandbox.closeSettingsPanel = () => {
    settingsClosed++;
    withHooks.settingsPanel.classList.remove('show');
    withHooks.settingsPanel.setAttribute('aria-hidden', 'true');
  };
  withHooks.sandbox.closeHistoryPanel = () => {
    historyClosed++;
    withHooks.historyPanel.classList.remove('show');
    withHooks.historyPanel.setAttribute('aria-hidden', 'true');
  };
  vm.runInNewContext(passwordSrc, withHooks.sandbox);
  withHooks.sandbox.handleAuthExpired();
  assert.equal(settingsClosed, 1);
  assert.equal(historyClosed, 1);
  assert.equal(withHooks.settingsPanel.classList.contains('show'), false);
  assert.equal(withHooks.settingsPanel.getAttribute('aria-hidden'), 'true');
  assert.equal(withHooks.historyPanel.classList.contains('show'), false);
  assert.equal(withHooks.historyPanel.getAttribute('aria-hidden'), 'true');

  // Case B: handleAuthExpired falls back cleanly without ui.js close hooks
  const noHooks = makePasswordSandbox(async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }));
  vm.runInNewContext(passwordSrc, noHooks.sandbox);
  noHooks.sandbox.handleAuthExpired();
  assert.equal(noHooks.settingsPanel.classList.contains('show'), false);
  assert.equal(noHooks.settingsPanel.getAttribute('aria-hidden'), 'true');
  assert.equal(noHooks.historyPanel.classList.contains('show'), false);
  assert.equal(noHooks.historyPanel.getAttribute('aria-hidden'), 'true');

  // Case C: handlePasswordSubmit serializes concurrent submits and releases lock in finally
  let loginCalls = 0;
  let resolveLogin;
  let shouldThrow = false;
  const submitEnv = makePasswordSandbox(async url => {
    if (url === '/api/auth/login') {
      loginCalls++;
      if (shouldThrow) throw new Error('network boom');
      return await new Promise(resolve => {
        resolveLogin = () => resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
      });
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
  vm.runInNewContext(passwordSrc, submitEnv.sandbox);
  submitEnv.passwordInput.value = 'secret';

  const first = submitEnv.sandbox.handlePasswordSubmit();
  const duplicate = submitEnv.sandbox.handlePasswordSubmit();
  assert.equal(loginCalls, 1, 'duplicate concurrent submit must be ignored');
  resolveLogin();
  await Promise.all([first, duplicate]);
  assert.equal(loginCalls, 1);

  // Lock must be released even after a failing/throwing login call
  shouldThrow = true;
  submitEnv.passwordInput.value = 'secret';
  await submitEnv.sandbox.handlePasswordSubmit();
  assert.equal(loginCalls, 2);

  shouldThrow = false;
  submitEnv.passwordInput.value = 'secret';
  const retry = submitEnv.sandbox.handlePasswordSubmit();
  resolveLogin();
  await retry;
  assert.equal(loginCalls, 3, 'submit lock must release in finally after failure');
});

// ---------------------------------------------------------------------------
// 3. P1 #11, P1 #3 (source-health side), P2 #25: search.js & source-health.js
// ---------------------------------------------------------------------------

test('v1.10.3 P1 #11: searchByAPIAndKeyWord supports options.maxPages & signal while staying backwards compatible', async () => {
  const [configSrc, customerSrc, searchSrc] = await Promise.all([
    read('js/config.js'),
    read('js/customer_site.js'),
    read('js/search.js')
  ]);

  let requestedPages = [];
  const fetchStub = async (url, init = {}) => {
    if (init.signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    const target = decodeURIComponent(String(url).replace('/proxy/', ''));
    const page = Number(new URL(target).searchParams.get('pg') || 1);
    requestedPages.push(page);
    return {
      ok: true,
      status: 200,
      json: async () => ({ pagecount: 25, list: [{ vod_id: page, vod_name: `测试剧 ${page}` }] })
    };
  };
  const sandbox = { console: { log() {}, warn() {}, error() {} }, URL, window: {}, fetch: fetchStub, AbortController, setTimeout, clearTimeout };
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  vm.runInContext(customerSrc, sandbox);
  vm.runInContext(searchSrc, sandbox);

  // 2-arg default still obeys API_CONFIG.search.maxPages (10)
  requestedPages = [];
  const all = await sandbox.searchByAPIAndKeyWord('ysgc', '测试剧');
  assert.equal(requestedPages.length, 10);
  assert.equal(all.length, 10);

  // options.maxPages = 1 fetches only page 1
  requestedPages = [];
  const onePage = await sandbox.searchByAPIAndKeyWord('ysgc', '测试剧', { maxPages: 1 });
  assert.deepEqual(requestedPages, [1]);
  assert.equal(onePage.length, 1);

  // options { maxPages: 2, onBatch, signal }
  requestedPages = [];
  const batches = [];
  const twoPages = await sandbox.searchByAPIAndKeyWord('ysgc', '测试剧', {
    maxPages: 2,
    onBatch: items => batches.push(items.length)
  });
  assert.deepEqual(requestedPages, [1, 2]);
  assert.equal(twoPages.length, 2);
  assert.deepEqual(batches, [1, 1]);

  // legacy (apiId, query, null, abortedSignal) short-circuits without fetching
  requestedPages = [];
  const controller = new AbortController();
  controller.abort();
  const aborted = await sandbox.searchByAPIAndKeyWord('ysgc', '测试剧', null, controller.signal);
  assert.deepEqual(plain(aborted), []);
  assert.deepEqual(requestedPages, []);

  // invalid maxPages falls back to configured cap (10); overly large maxPages caps at 10
  requestedPages = [];
  await sandbox.searchByAPIAndKeyWord('ysgc', '测试剧', { maxPages: 0 });
  assert.equal(requestedPages.length, 10);
  requestedPages = [];
  await sandbox.searchByAPIAndKeyWord('ysgc', '测试剧', { maxPages: 99 });
  assert.equal(requestedPages.length, 10);
});

test('v1.10.3 P1 #11/#3 & P2 #25: source-health maxPages:1, empty detailParams, body timeout, empty m3u8, degraded history, probe lock, family release', async () => {
  const [configSrc, healthSrc] = await Promise.all([read('js/config.js'), read('js/source-health.js')]);
  const searchCalls = [];
  const apiCalls = [];
  const timerState = { nextId: 1, active: new Set(), cleared: new Set(), callbacks: new Map() };
  let fetchImpl = async () => new Response('#EXTM3U\n#EXTINF:6,\nseg.ts\n', {
    status: 200,
    headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
  });

  const storage = createMemoryStorage();
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    AbortController,
    DOMException,
    TextDecoder,
    performance,
    setTimeout: (fn, ms) => {
      const id = timerState.nextId++;
      timerState.active.add(id);
      timerState.callbacks.set(id, { fn, ms });
      return id;
    },
    clearTimeout: id => {
      timerState.active.delete(id);
      timerState.cleared.add(id);
      timerState.callbacks.delete(id);
    },
    navigator: { onLine: true, connection: { saveData: false } },
    location: { origin: 'https://tv.example', search: '' },
    document: { readyState: 'loading', addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    localStorage: storage,
    fetch: (url, opts) => fetchImpl(url, opts),
    searchByAPIAndKeyWord: async (sourceId, query, options) => {
      searchCalls.push({ sourceId, query, options: options ? plain(options) : options });
      return [{ vod_id: '101', vod_name: '阿凡达' }];
    },
    handleApiRequest: async url => {
      apiCalls.push(String(url));
      return JSON.stringify({ code: 200, episodes: ['https://cdn.example/video.m3u8'] });
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(configSrc, sandbox);
  sandbox.window.API_SITES = {
    s1: { name: 'S1', api: 'https://s1.example/api', family: 'famA' },
    s2: { name: 'S2', api: 'https://s2.example/api', family: 'famA' },
    s3: { name: 'S3', api: 'https://s3.example/api', family: 'famB' },
    s4: { name: 'S4', api: 'https://s4.example/api' }
  };
  vm.runInContext(healthSrc, sandbox);

  // 1) probeSourceHealth passes { maxPages: 1 }
  const okReport = await sandbox.window.probeSourceHealth('s1');
  assert.equal(okReport.status, 'ok');
  assert.deepEqual(searchCalls[0], { sourceId: 's1', query: '阿凡达', options: { maxPages: 1 } });

  // 2) empty body with mpegurl Content-Type fails
  fetchImpl = async () => new Response('', {
    status: 200,
    headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
  });
  const emptyM3u8 = await sandbox.window.probeSourceHealth('s1');
  assert.equal(emptyM3u8.playableOk, false);
  assert.equal(emptyM3u8.status, 'degraded');

  // 3) deleted custom source (empty getDetailApiParamsForSource) fails without calling /api/detail
  apiCalls.length = 0;
  const badCustom = await sandbox.window.probeSourceHealth('custom_99');
  assert.equal(badCustom.searchOk, true);
  assert.equal(badCustom.detailOk, false);
  assert.equal(apiCalls.length, 0, 'must not call /api/detail when detailApiParams is empty');

  // 4) fetchWithTimeout keeps timeout active until body read completes (not cleared on headers)
  let resolveBody;
  let clearedDuringBodyRead = null;
  let capturedTimerId = null;
  fetchImpl = async () => {
    capturedTimerId = [...timerState.active].at(-1);
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/vnd.apple.mpegurl' },
      text: async () => {
        clearedDuringBodyRead = timerState.cleared.has(capturedTimerId);
        return await new Promise(resolve => { resolveBody = () => resolve('#EXTM3U\n#EXTINF:6,\na.ts\n'); });
      }
    };
  };
  const bodyProbePromise = sandbox.window.probeSourceHealth('s1');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(clearedDuringBodyRead, false, 'timeout must stay armed while reading response body');
  resolveBody();
  const bodyProbe = await bodyProbePromise;
  assert.equal(bodyProbe.playableOk, true);
  assert.equal(timerState.cleared.has(capturedTimerId), true, 'timeout must clear in finally after body read');

  // 5) runSourceHealthCheck waits for shared probe lock before probing
  fetchImpl = async () => new Response('#EXTM3U\n#EXTINF:6,\nseg.ts\n', {
    status: 200,
    headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
  });
  searchCalls.length = 0;
  let releaseLock;
  sandbox.window.__libretvSourceProbeLock = {
    owner: 'autopilot',
    promise: new Promise(resolve => { releaseLock = resolve; }),
    startedAt: Date.now()
  };
  const diagPromise = sandbox.window.runSourceHealthCheck(['s1']);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(searchCalls.length, 0, 'runSourceHealthCheck must wait for __libretvSourceProbeLock');
  sandbox.window.__libretvSourceProbeLock = null;
  releaseLock();
  const diagReport = await diagPromise;
  assert.equal(diagReport.sources.length, 1);
  assert.equal(searchCalls.length, 1);
  assert.equal(sandbox.window.__libretvSourceProbeLock, null);

  // 6) weeklySwaps releases old source's family when replaced by another family
  const { weeklySwaps } = sandbox.window.SourceBenchmark.logic;
  const swapOutcome = weeklySwaps({
    siteMap: {
      a1: { name: 'A1', family: 'famA' },
      a2: { name: 'A2', family: 'famA' },
      x1: { name: 'X1', family: 'famX' },
      c1: { name: 'C1', family: 'famC' }
    },
    selected: ['a1', 'x1'],
    results: {
      a1: { ok: false, reason: '无法访问' },
      x1: { ok: true, kbps: 100 },
      c1: { ok: true, kbps: 2000 },
      a2: { ok: true, kbps: 1500 }
    }
  });
  assert.deepEqual(plain(swapOutcome.swaps), [
    { from: 'a1', to: 'c1', reason: '已无法使用' },
    { from: 'x1', to: 'a2', reason: '明显变慢' }
  ]);
  assert.deepEqual(plain(swapOutcome.selected), ['c1', 'a2']);

  // Keeps family locked if another selected source still belongs to that family
  const keepFamOutcome = weeklySwaps({
    siteMap: {
      a1: { name: 'A1', family: 'famA' },
      a2: { name: 'A2', family: 'famA' },
      a3: { name: 'A3', family: 'famA' },
      x1: { name: 'X1', family: 'famX' },
      c1: { name: 'C1', family: 'famC' }
    },
    selected: ['a1', 'a3', 'x1'],
    results: {
      a1: { ok: false, reason: '无法访问' },
      a3: { ok: true, kbps: 1000 },
      x1: { ok: true, kbps: 100 },
      c1: { ok: true, kbps: 2000 },
      a2: { ok: true, kbps: 1500 }
    }
  });
  assert.deepEqual(plain(keepFamOutcome.swaps), [
    { from: 'a1', to: 'c1', reason: '已无法使用' }
  ]);
  assert.deepEqual(plain(keepFamOutcome.selected), ['c1', 'a3', 'x1']);

  // 7) syncHistoryFromBenchmark marks searchOk:true + ok:false as 'degraded' (and decide() does not disable it as unreachable)
  const { decide } = sandbox.window.SourceAutopilot.logic;
  const degradedDecision = decide({
    history: {
      s1: [
        { day: '2026-10-01', status: 'degraded', reason: '视频加载失败' },
        { day: '2026-10-02', status: 'degraded', reason: '视频加载失败' },
        { day: '2026-10-03', status: 'degraded', reason: '视频加载失败' }
      ],
      s3: [{ day: '2026-10-03', status: 'ok' }]
    },
    selected: ['s1', 's3'],
    siteMap: sandbox.window.API_SITES
  });
  assert.deepEqual(plain(degradedDecision.disable), []);

  // Verify scheduleAutomatic calls syncHistoryFromBenchmark with a video-load failure result
  const scheduled = [];
  const benchSandbox = {
    ...sandbox,
    window: null,
    localStorage: createMemoryStorage(),
    document: {
      readyState: 'complete',
      addEventListener() {},
      getElementById: id => (id === 'apiCheckboxes' ? {} : null),
      querySelectorAll: () => []
    },
    setTimeout: (fn, ms) => {
      if (ms === 8000) {
        scheduled.push(fn);
        return 999;
      }
      return setTimeout(fn, ms);
    },
    clearTimeout,
    getApiSearchContext: id => ({ apiBaseUrl: `https://${id}.example/api` }),
    fetchVodApiJson: async () => ({ list: [{ vod_id: '1', vod_play_url: '正片$https://cdn.example/1.m3u8' }] })
  };
  benchSandbox.window = benchSandbox;
  vm.createContext(benchSandbox);
  vm.runInContext(configSrc, benchSandbox);
  benchSandbox.window.API_SITES = {
    s1: { name: 'S1', api: 'https://s1.example/api' },
    s2: { name: 'S2', api: 'https://s2.example/api' }
  };
  benchSandbox.window.SourceSpeed = {
    probeEpisodeUrl: async url => {
      if (url.includes('1.m3u8') && benchSandbox.__failNext) {
        benchSandbox.__failNext = false;
        throw new Error('stream failed');
      }
      return { kbps: 800, latencyMs: 50, transport: 'hls' };
    }
  };
  let callNum = 0;
  benchSandbox.window.SourceSpeed.probeEpisodeUrl = async () => {
    callNum++;
    if (callNum === 1) throw new Error('video failed');
    return { kbps: 1200, latencyMs: 40, transport: 'hls' };
  };
  vm.runInContext(healthSrc, benchSandbox);
  scheduled[0]();
  await new Promise(resolve => setTimeout(resolve, 60));
  const hist = JSON.parse(benchSandbox.localStorage.getItem('sourceHealthHistoryV1'));
  assert.equal(hist.s1.at(-1).status, 'degraded');
  assert.equal(hist.s1.at(-1).reason, '视频加载失败');
  assert.equal(hist.s2.at(-1).status, 'ok');
});

// ---------------------------------------------------------------------------
// 4. P1 #12: self-contained dark Aurora offline.html
// ---------------------------------------------------------------------------

test('v1.10.3 P1 #12: offline.html is self-contained dark Aurora with explicit SVG size and retry action', async () => {
  const html = await read('offline.html');
  assert.doesNotMatch(html, /css\/styles\.css/);
  assert.doesNotMatch(html, /css\/theme\.css/);
  assert.doesNotMatch(html, /css\/tailwind\.css/);
  assert.doesNotMatch(html, /js\/pwa-register\.js/);
  assert.match(html, /<meta name="theme-color" content="#07070d">/);
  assert.match(html, /<style>[\s\S]*#07070d[\s\S]*<\/style>/);
  assert.match(html, /<svg[^>]*width="40"[^>]*height="40"[^>]*aria-hidden="true"/);
  assert.match(html, /<button[^>]*onclick="location\.reload\(\)"[^>]*>重试<\/button>/);
  assert.match(html, /<a href="\/"[^>]*>返回首页<\/a>/);
});
