import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const readProjectFile = file => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, String(v)]));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
    clear: () => { map.clear(); }
  };
}

function createFakeElement(tag = 'div', id = '', init = {}) {
  const classes = new Set(init.classes || []);
  const attrs = new Map(Object.entries(init.attrs || {}));
  const listeners = new Map();
  let html = init.innerHTML || '';
  const el = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    id,
    type: init.type || '',
    value: init.value || '',
    checked: Boolean(init.checked),
    disabled: Boolean(init.disabled),
    hidden: Boolean(init.hidden),
    textContent: init.textContent || '',
    title: '',
    dataset: { ...(init.dataset || {}) },
    style: { ...(init.style || {}) },
    children: [],
    parentNode: null,
    isConnected: init.isConnected !== false,
    onclick: null,
    get className() {
      return [...classes].join(' ');
    },
    set className(val) {
      classes.clear();
      for (const token of String(val || '').split(/\s+/).filter(Boolean)) {
        classes.add(token);
      }
    },
    get innerHTML() {
      return html;
    },
    set innerHTML(val) {
      html = String(val || '');
    },
    get firstChild() {
      return el.children[0] || null;
    },
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      contains: n => classes.has(n),
      toggle: (n, force) => {
        const next = force === undefined ? !classes.has(n) : Boolean(force);
        if (next) classes.add(n);
        else classes.delete(n);
        return next;
      }
    },
    setAttribute: (k, v) => { attrs.set(k, String(v)); },
    getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: k => { attrs.delete(k); },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent: async evt => {
      const event = typeof evt === 'string' ? { type: evt, target: el, preventDefault() {}, stopPropagation() {} } : { target: el, preventDefault() {}, stopPropagation() {}, ...evt };
      for (const fn of [...(listeners.get(event.type) || [])]) {
        await fn.call(el, event);
      }
    },
    click: async () => {
      await el.dispatchEvent({ type: 'click', target: el, preventDefault() {}, stopPropagation() {} });
      if (typeof el.onclick === 'function') await el.onclick();
    },
    focus: () => {
      if (el._doc) el._doc.activeElement = el;
    },
    closest: () => null,
    contains: node => {
      if (node === el) return true;
      return el.children.some(child => child === node || child.contains?.(node));
    },
    appendChild: child => {
      if (child.tagName === 'FRAGMENT') {
        const items = [...child.children];
        child.children = [];
        for (const item of items) el.appendChild(item);
        return child;
      }
      child.parentNode = el;
      child.isConnected = true;
      el.children.push(child);
      return child;
    },
    append: (...nodes) => {
      for (const n of nodes) el.appendChild(n);
    },
    insertAdjacentHTML: (_pos, snippet) => {
      html += String(snippet || '');
    },
    replaceChildren: (...nodes) => {
      for (const child of el.children) {
        child.parentNode = null;
        child.isConnected = false;
      }
      el.children = [];
      for (const node of nodes) el.appendChild(node);
    },
    removeChild: child => {
      const idx = el.children.indexOf(child);
      if (idx >= 0) el.children.splice(idx, 1);
      child.parentNode = null;
      child.isConnected = false;
      return child;
    },
    remove: () => {
      el.parentNode?.removeChild(el);
    },
    querySelector: () => null,
    querySelectorAll: () => []
  };
  return el;
}

function createFakeTimerHost() {
  let nextId = 1;
  const timers = new Map();
  const intervals = new Map();
  return {
    timers,
    intervals,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: id => {
      const entry = timers.get(id);
      if (entry) {
        entry.cleared = true;
        timers.delete(id);
      }
    },
    setInterval: (fn, ms) => {
      const id = nextId++;
      intervals.set(id, { id, fn, ms, cleared: false });
      return id;
    },
    clearInterval: id => {
      const entry = intervals.get(id);
      if (entry) {
        entry.cleared = true;
        intervals.delete(id);
      }
    },
    runTimeout: ms => {
      for (const [id, entry] of [...timers.entries()]) {
        if (ms === undefined || entry.ms === ms) {
          timers.delete(id);
          entry.fn();
        }
      }
    },
    tickInterval: () => {
      for (const entry of [...intervals.values()]) {
        entry.fn();
      }
    }
  };
}

// ---------------------------------------------------------------------------
// V09①: TV back key closes danmaku panel via window.closeDanmakuPanel()
// ---------------------------------------------------------------------------
test('V09① tv-mode back prefers window.closeDanmakuPanel and falls back to hidden = true', async () => {
  const source = await readProjectFile('js/tv-mode.js');
  const danmakuPanel = createFakeElement('div', '', { classes: ['danmaku-panel'] });
  const importUrlModal = createFakeElement('div', 'importUrlModal');
  const closeUrlBtn = createFakeElement('button', 'closeUrlModal');
  let closeUrlClicks = 0;
  let cancelImportCalls = 0;
  closeUrlBtn.addEventListener('click', () => {
    closeUrlClicks++;
    importUrlModal.remove();
  });
  importUrlModal._cancelImport = () => { cancelImportCalls++; };
  importUrlModal.querySelector = sel => (sel === '#closeUrlModal' ? closeUrlBtn : null);

  let activePanel = danmakuPanel;
  let activeImportModal = null;
  let closeDanmakuCalls = 0;
  const body = createFakeElement('body');
  if (importUrlModal) body.appendChild(importUrlModal);

  const sandbox = {
    console,
    navigator: { userAgent: 'LibreTVApp/1.2.3 TV' },
    location: { search: '?tv=1' },
    localStorage: createMemoryStorage(),
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    window: null,
    document: {
      documentElement: createFakeElement('html'),
      body,
      activeElement: body,
      getElementById: id => (id === 'importUrlModal' ? activeImportModal : null),
      querySelector: sel => (sel === '.danmaku-panel:not([hidden])' ? activePanel : null),
      querySelectorAll: () => []
    }
  };
  sandbox.addEventListener = () => {};
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);

  // 1) Prefers window.closeDanmakuPanel when defined and returns true
  sandbox.closeDanmakuPanel = () => {
    closeDanmakuCalls++;
    return true;
  };
  assert.equal(sandbox.LibreTVBack(), true);
  assert.equal(closeDanmakuCalls, 1);
  assert.equal(danmakuPanel.hidden, false, 'should delegate closing to closeDanmakuPanel without mutating hidden directly');

  // 2) Falls back to danmakuPanel.hidden = true when closeDanmakuPanel returns false
  sandbox.closeDanmakuPanel = () => {
    closeDanmakuCalls++;
    return false;
  };
  assert.equal(sandbox.LibreTVBack(), true);
  assert.equal(closeDanmakuCalls, 2);
  assert.equal(danmakuPanel.hidden, true);

  // 3) Falls back to danmakuPanel.hidden = true when closeDanmakuPanel is absent
  danmakuPanel.hidden = false;
  delete sandbox.closeDanmakuPanel;
  assert.equal(sandbox.LibreTVBack(), true);
  assert.equal(danmakuPanel.hidden, true);

  // 3) Closes importUrlModal via _cancelImport + #closeUrlModal click
  activePanel = null;
  activeImportModal = importUrlModal;
  importUrlModal.getBoundingClientRect = () => ({ width: 200, height: 200, top: 0, left: 0, right: 200, bottom: 200 });
  assert.equal(sandbox.LibreTVBack(), true);
  assert.equal(cancelImportCalls, 1);
  assert.equal(closeUrlClicks, 1);
  assert.equal(importUrlModal.parentNode, null);
});

// ---------------------------------------------------------------------------
// V27: Douban filter .finally guard + clearDoubanAutoLoadTimer lifecycle
// ---------------------------------------------------------------------------
test('V27 douban guards stale .finally unlocking and clears doubanAutoLoadTimer on transitions', async () => {
  const timerHost = createFakeTimerHost();
  const container = createFakeElement('div', 'douban-results');
  const moreButton = createFakeElement('button', 'douban-more', { style: { display: '' }, textContent: '加载更多' });
  const movieToggle = createFakeElement('button', 'douban-movie-toggle');
  const tvToggle = createFakeElement('button', 'douban-tv-toggle');
  const doubanArea = createFakeElement('section', 'doubanArea');
  const doubanTags = createFakeElement('div', 'douban-tags');
  const doubanFilterPanel = createFakeElement('div', 'douban-filter-panel');
  const doubanHiddenNote = createFakeElement('div', 'douban-hidden-note');
  const searchInput = createFakeElement('input', 'searchInput');
  const results = createFakeElement('div', 'results');
  const resultsArea = createFakeElement('section', 'resultsArea', { classes: ['hidden'] });
  const byId = new Map([
    ['douban-results', container],
    ['douban-more', moreButton],
    ['douban-movie-toggle', movieToggle],
    ['douban-tv-toggle', tvToggle],
    ['doubanArea', doubanArea],
    ['douban-tags', doubanTags],
    ['douban-filter-panel', doubanFilterPanel],
    ['douban-hidden-note', doubanHiddenNote],
    ['searchInput', searchInput],
    ['results', results],
    ['resultsArea', resultsArea]
  ]);
  const storage = createMemoryStorage({ doubanEnabled: 'true' });

  const deferreds = [];
  const createDeferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  let createdCardIndex = 0;
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    AbortController,
    localStorage: storage,
    setTimeout: timerHost.setTimeout,
    clearTimeout: timerHost.clearTimeout,
    showToast() {},
    escapeHtmlAttr: v => String(v),
    normalizeImageUrl: v => String(v || ''),
    resetSearchArea() {},
    PROXY_URL: '/proxy/',
    location: { pathname: '/', search: '' },
    window: null,
    document: {
      body: createFakeElement('body'),
      addEventListener() {},
      getElementById: id => byId.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createDocumentFragment: () => createFakeElement('fragment'),
      createElement: tag => {
        const el = createFakeElement(tag, `dyn-${createdCardIndex++}`);
        el.querySelectorAll = () => [];
        return el;
      }
    },
    DoubanFilter: {
      readState: () => ({ open: true, movie: {}, tv: {} }),
      writeState() {},
      renderPanel() {},
      buildRecommendUrl: (_kind, _filter, start) => `https://movie.douban.com/j/new?start=${start}`,
      buildTagUrl: (_kind, tag, start) => `https://movie.douban.com/j/tag?t=${tag}&start=${start}`,
      mapRecommend: data => data
    },
    fetchDoubanData: () => {
      const d = createDeferred();
      deferreds.push(d);
      return d.promise;
    }
  };
  sandbox.window = Object.assign(sandbox, {
    DoubanFilter: sandbox.DoubanFilter,
    scrollTo() {},
    SourceAvailability: {
      check: async () => false
    }
  });
  vm.createContext(sandbox);
  vm.runInContext(await readProjectFile('js/douban.js'), sandbox);
  sandbox.fetchDoubanDataShared = () => {
    const d = createDeferred();
    deferreds.push(d);
    return d.promise;
  };

  // Trigger request 1 (load more) and supersede with request 2 (load more)
  const p1 = sandbox.loadDoubanFilterResults(false);
  assert.equal(moreButton.disabled, true);
  assert.equal(moreButton.textContent, '加载中…');

  const p2 = sandbox.loadDoubanFilterResults(false);
  assert.equal(deferreds.length, 2);

  // Settle stale request 1 -> must NOT unlock moreButton
  deferreds[0].resolve({ subjects: [], received: 0, total: 50 });
  await p1;
  assert.equal(moreButton.disabled, true, 'stale finally must not re-enable load-more button');
  assert.equal(moreButton.textContent, '加载中…');

  // Settle current request 2 -> unlocks moreButton
  deferreds[1].resolve({ subjects: [], received: 0, total: 50 });
  await p2;
  assert.equal(moreButton.disabled, false);
  assert.equal(moreButton.textContent, '加载更多');

  // Helper to verify clearDoubanAutoLoadTimer cancels pending auto-load timers across transitions
  const scheduleAutoLoad = () => {
    container.children = [];
    sandbox.maybeAutoLoadMoreDouban(container);
    assert.equal(timerHost.timers.size, 1);
  };

  scheduleAutoLoad();
  const pReset = sandbox.loadDoubanFilterResults(true);
  assert.equal(timerHost.timers.size, 0, 'loadDoubanFilterResults(true) must clear pending auto-load timer');
  deferreds[2].resolve({ subjects: [], received: 0, total: 0 });
  await pReset;

  scheduleAutoLoad();
  const pRec = sandbox.renderRecommend('热门', 16, 0);
  assert.equal(timerHost.timers.size, 0, 'renderRecommend() must clear pending auto-load timer');
  deferreds[3].resolve({ subjects: [], received: 0, total: 0 });
  await pRec;

  sandbox.renderDoubanMovieTvSwitch();
  scheduleAutoLoad();
  await tvToggle.dispatchEvent('click');
  assert.equal(timerHost.timers.size, 0, 'switching to TV must clear pending auto-load timer');
  deferreds[4].resolve({ subjects: [], received: 0, total: 0 });
  await Promise.resolve();

  scheduleAutoLoad();
  sandbox.resetToHome();
  assert.equal(timerHost.timers.size, 0, 'resetToHome() must clear pending auto-load timer');
});

// ---------------------------------------------------------------------------
// V28: URL import AbortController/timeout/10MiB limit + focusable file btn + cancel reload
// ---------------------------------------------------------------------------
test('V28 app.js importConfigFromUrl enforces 15s timeout, 10 MiB limit (header/stream/text), and aborts on close', async () => {
  const timerHost = createFakeTimerHost();
  const body = createFakeElement('body');
  const configUrlInput = createFakeElement('configUrl', '', { value: 'https://cfg.example/settings.json' });
  const confirmUrlBtn = createFakeElement('confirmUrlImport');
  const closeUrlBtn = createFakeElement('closeUrlModal');
  const cancelUrlBtn = createFakeElement('cancelUrlImport');
  const statusEl = createFakeElement('urlImportStatus', '', { classes: ['hidden'] });
  const urlModalChildren = new Map([
    ['configUrl', configUrlInput],
    ['confirmUrlImport', confirmUrlBtn],
    ['closeUrlModal', closeUrlBtn],
    ['cancelUrlImport', cancelUrlBtn],
    ['urlImportStatus', statusEl]
  ]);
  const toasts = [];
  let appliedCount = 0;
  let reloadCount = 0;
  let fetchImpl = async () => ({ ok: true, status: 200, text: async () => '{"name":"LibreTV-Settings","data":{}}' });

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    AbortController,
    Uint8Array,
    TextEncoder,
    TextDecoder,
    Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
    DEFAULT_SELECTED_APIS: ['ysgc'],
    API_SITES: { ysgc: { name: 'YSGC', api: 'https://ysgc.example/api' } },
    PLAYER_CONFIG: { adFilteringStorage: 'adFilteringEnabled' },
    localStorage: createMemoryStorage(),
    setTimeout: timerHost.setTimeout,
    clearTimeout: timerHost.clearTimeout,
    location: { origin: 'https://tv.example', pathname: '/', search: '', href: 'https://tv.example/', reload: () => { reloadCount++; } },
    showToast: (msg, type) => toasts.push({ msg, type }),
    showLoading() { throw new Error('must not block #importUrlModal with z-50 #loading overlay'); },
    hideLoading() {},
    validateAndMigrateConfig: async cfg => ({ data: cfg.data || {}, migrationMessages: [] }),
    applyConfigData: () => { appliedCount++; },
    fetch: (url, opts) => fetchImpl(url, opts),
    window: null,
    document: {
      body,
      addEventListener() {},
      getElementById: id => urlModalChildren.get(id) || body.children.find(c => c.id === id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: tag => createFakeElement(tag)
    }
  };
  sandbox.window = { location: sandbox.location, addEventListener() {} };
  vm.createContext(sandbox);
  vm.runInContext(await readProjectFile('js/app.js'), sandbox);

  // 1) 15s timeout aborts fetch and shows timeout toast
  let capturedSignal = null;
  fetchImpl = (_url, opts) => new Promise((_resolve, reject) => {
    capturedSignal = opts.signal;
    opts.signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
  });
  await sandbox.importConfigFromUrl();
  const pendingTimeout = confirmUrlBtn.dispatchEvent('click');
  assert.equal(confirmUrlBtn.disabled, true);
  assert.equal(statusEl.classList.contains('hidden'), false);
  timerHost.runTimeout(15000);
  await pendingTimeout;
  assert.equal(capturedSignal.aborted, true);
  assert.match(toasts.at(-1).msg, /超时/);
  assert.equal(confirmUrlBtn.disabled, false);
  assert.equal(appliedCount, 0);

  // 2) Cancel/close during pending fetch aborts without toast, apply, or reload
  toasts.length = 0;
  let lateResolve;
  fetchImpl = (_url, opts) => new Promise(resolve => {
    capturedSignal = opts.signal;
    lateResolve = resolve;
  });
  const pendingCancel = confirmUrlBtn.dispatchEvent('click');
  await cancelUrlBtn.dispatchEvent('click');
  assert.equal(capturedSignal.aborted, true);
  assert.equal(body.children.length, 0);
  lateResolve({ ok: true, status: 200, text: async () => '{"name":"LibreTV-Settings","data":{"x":1}}' });
  await pendingCancel;
  assert.equal(appliedCount, 0, 'late response after modal close must not overwrite localStorage');
  assert.equal(reloadCount, 0);
  assert.equal(toasts.length, 0, 'user cancel must not emit error toast');

  // 3) Rejects Content-Length > 10 MiB
  await sandbox.importConfigFromUrl();
  fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: k => (k.toLowerCase() === 'content-length' ? String(10 * 1024 * 1024 + 1) : null) },
    text: async () => { throw new Error('should not read body when Content-Length exceeds limit'); }
  });
  await confirmUrlBtn.dispatchEvent('click');
  assert.match(toasts.at(-1).msg, /10MB/);
  assert.equal(appliedCount, 0);

  // 4) Rejects streaming body > 10 MiB and cancels reader
  let readerCancelled = false;
  let reads = 0;
  const bigChunk = new Uint8Array(6 * 1024 * 1024);
  fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: {
      getReader: () => ({
        read: async () => (reads++ < 2 ? { done: false, value: bigChunk } : { done: true }),
        cancel: async () => { readerCancelled = true; },
        releaseLock() {}
      })
    }
  });
  await confirmUrlBtn.dispatchEvent('click');
  assert.equal(readerCancelled, true);
  assert.match(toasts.at(-1).msg, /10MB/);
  assert.equal(appliedCount, 0);

  // 5) Rejects fallback .text() exceeding 10 MiB UTF-8 bytes
  const bigMultibyte = '中'.repeat(3_600_000); // ~10.8 MB UTF-8
  fetchImpl = async () => ({
    ok: true,
    status: 200,
    text: async () => bigMultibyte
  });
  await confirmUrlBtn.dispatchEvent('click');
  assert.match(toasts.at(-1).msg, /10MB/);
  assert.equal(appliedCount, 0);

  // 6) Cancel during async validateAndMigrateConfig prevents applyConfigData & reload
  let resolveValidate;
  sandbox.validateAndMigrateConfig = () => new Promise(resolve => { resolveValidate = resolve; });
  fetchImpl = async () => ({ ok: true, status: 200, text: async () => '{"name":"LibreTV-Settings","data":{"k":1}}' });
  const pendingValidate = confirmUrlBtn.dispatchEvent('click');
  await new Promise(r => setImmediate(r));
  await closeUrlBtn.dispatchEvent('click');
  resolveValidate({ data: { k: 1 }, migrationMessages: [] });
  await pendingValidate;
  assert.equal(appliedCount, 0);
  assert.equal(reloadCount, 0);
});

test('V28 ui.js showImportBox exposes focusable chooseFile button and cancellable reload countdown', async () => {
  const timerHost = createFakeTimerHost();
  const dropZone = createFakeElement('dropZone');
  const fileInput = createFakeElement('ChooseFile');
  const chooseFileBtn = createFakeElement('chooseFileBtn');
  const closeBtn = createFakeElement('closeBoxModal');
  const cancelBtn = createFakeElement('cancelBoxModal');
  const countdownEl = createFakeElement('countdown', '', { textContent: '3' });
  let fileInputClicks = 0;
  fileInput.click = () => { fileInputClicks++; };

  const body = createFakeElement('body');
  const toasts = [];
  const byId = new Map([
    ['dropZone', dropZone],
    ['ChooseFile', fileInput],
    ['chooseFileBtn', chooseFileBtn],
    ['closeBoxModal', closeBtn],
    ['cancelBoxModal', cancelBtn],
    ['countdown', countdownEl]
  ]);

  const sandbox = {
    console,
    URL,
    localStorage: createMemoryStorage(),
    escapeHtmlAttr: v => String(v),
    setTimeout: timerHost.setTimeout,
    clearTimeout: timerHost.clearTimeout,
    setInterval: timerHost.setInterval,
    clearInterval: timerHost.clearInterval,
    window: { addEventListener() {} },
    document: {
      body,
      addEventListener() {},
      getElementById: id => byId.get(id) || body.children.find(c => c.id === id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: tag => createFakeElement(tag)
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(await readProjectFile('js/ui.js'), sandbox);
  // Capture toasts emitted by cancelReload
  sandbox.showToast = (msg, type) => toasts.push({ msg, type });

  sandbox.showImportBox(async () => true);
  const importModal = body.children[0];
  assert.match(importModal.innerHTML, /<button[^>]+id="chooseFileBtn"[^>]*>选择文件<\/button>/);
  assert.match(importModal.innerHTML, /<input[^>]+id="ChooseFile"[^>]+tabindex="-1"[^>]+aria-hidden="true"/);
  assert.equal(/<input[^>]+id="ChooseFile"[^>]*\shidden(?=[\s/>])/.test(importModal.innerHTML), false);
  await chooseFileBtn.click();
  assert.equal(fileInputClicks, 1);

  // Countdown modal supports cancel
  let reloaded = 0;
  sandbox.showImportReloadCountdown('配置文件导入成功', () => { reloaded++; });
  const countdownModal = body.children.find(c => c.id === 'messageBoxModal');
  assert.ok(countdownModal);
  assert.match(countdownModal.innerHTML, /id="cancelBoxModal"[^>]*>取消<\/button>/);
  timerHost.tickInterval();
  assert.equal(countdownEl.textContent, '2');
  await cancelBtn.click();
  assert.equal(timerHost.intervals.size, 0);
  assert.equal(reloaded, 0);
  assert.equal(body.children.some(c => c.id === 'messageBoxModal'), false);
  assert.match(toasts.at(-1).msg, /已取消自动刷新/);

  // Countdown modal reloads at 0 when not cancelled
  sandbox.showImportReloadCountdown('配置文件导入成功', () => { reloaded++; });
  timerHost.tickInterval();
  timerHost.tickInterval();
  timerHost.tickInterval();
  assert.equal(reloaded, 1);
  assert.equal(timerHost.intervals.size, 0);

  // Scoped binding: even if another modal with a duplicate #closeBoxModal is still in DOM,
  // showImportReloadCountdown binds strictly to its own #closeBoxModal inside #messageBoxModal
  const staleCloseBtn = createFakeElement('button', 'closeBoxModal');
  const ownCloseBtn = createFakeElement('button', 'closeBoxModal');
  const ownCancelBtn = createFakeElement('button', 'cancelBoxModal');
  const ownCountdownEl = createFakeElement('span', 'countdown', { textContent: '3' });
  let staleClicked = 0;
  staleCloseBtn.addEventListener('click', () => { staleClicked++; });
  byId.set('closeBoxModal', staleCloseBtn);
  const origCreate = sandbox.document.createElement;
  sandbox.document.createElement = tag => {
    const el = origCreate(tag);
    el.querySelector = sel => ({
      '#closeBoxModal': ownCloseBtn,
      '#cancelBoxModal': ownCancelBtn,
      '#countdown': ownCountdownEl
    }[sel] || null);
    return el;
  };
  reloaded = 0;
  sandbox.showImportReloadCountdown('配置文件导入成功', () => { reloaded++; });
  await ownCloseBtn.click();
  assert.equal(staleClicked, 0);
  assert.equal(reloaded, 0);
  assert.equal(timerHost.intervals.size, 0);
  assert.equal(body.children.some(c => c.id === 'messageBoxModal'), false);
});

test('V28 app.js importConfig removes #showImportBoxModal before showing reload countdown', async () => {
  const order = [];
  const importModal = createFakeElement('div', 'showImportBoxModal');
  const body = createFakeElement('body');
  body.appendChild(importModal);
  let capturedHandler = null;
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController,
    Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
    DEFAULT_SELECTED_APIS: [],
    API_SITES: {},
    PLAYER_CONFIG: { adFilteringStorage: 'adFilteringEnabled' },
    localStorage: createMemoryStorage(),
    setTimeout: () => 1,
    clearTimeout() {},
    showToast() {},
    showImportBox: fn => { capturedHandler = fn; },
    validateAndMigrateConfig: async cfg => ({ data: cfg.data || {}, migrationMessages: [] }),
    applyConfigData: () => { order.push('apply'); },
    FileReader: class {
      readAsText(file) {
        this.result = file._content;
        this.onload?.();
      }
    },
    window: null,
    document: {
      body,
      addEventListener() {},
      getElementById: id => (id === 'showImportBoxModal' ? body.children.find(c => c.id === id) || null : null),
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: tag => createFakeElement(tag)
    }
  };
  sandbox.window = {
    addEventListener() {},
    location: { reload: () => {} },
    showImportReloadCountdown: () => {
      order.push(body.children.some(c => c.id === 'showImportBoxModal') ? 'countdown-with-dup' : 'countdown-clean');
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(await readProjectFile('js/app.js'), sandbox);
  await sandbox.importConfig();
  const ok = await capturedHandler({ name: 'cfg.json', type: 'application/json', size: 32, _content: '{"name":"LibreTV-Settings","data":{}}' });
  assert.equal(ok, true);
  assert.deepEqual(order, ['apply', 'countdown-clean']);
});

// ---------------------------------------------------------------------------
// V29: Hidden built-in adult API retention + storage event.key === null sync
// ---------------------------------------------------------------------------
test('V29 app.js retains unrendered built-in adult APIs and updates count clearly', async () => {
  const storage = createMemoryStorage({
    hasInitializedDefaults: 'true',
    yellowFilterEnabled: 'true',
    selectedAPIs: JSON.stringify(['normal1', 'normal2', 'adult1']),
    customAPIs: '[]'
  });
  const normal1Cb = createFakeElement('input', 'api_normal1', { checked: true, dataset: { api: 'normal1' } });
  const normal2Cb = createFakeElement('input', 'api_normal2', { checked: false, dataset: { api: 'normal2' } });
  const yellowToggle = createFakeElement('input', 'yellowFilterToggle', { checked: true });
  const yellowWrap = createFakeElement('div');
  const yellowCard = createFakeElement('div');
  const desc = createFakeElement('p');
  yellowWrap.parentNode = yellowCard;
  yellowToggle.closest = () => yellowWrap;
  yellowCard.querySelector = sel => (sel === 'p.filter-description' ? desc : null);
  const selectedApiCount = createFakeElement('span', 'selectedApiCount');

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController,
    Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
    HIDE_BUILTIN_ADULT_APIS: false,
    DEFAULT_SELECTED_APIS: ['normal1', 'normal2'],
    DEFAULT_API_MIGRATION_KEY: 'defaultApiMigrationVersion',
    DEFAULT_API_MIGRATION_VERSION: 'v1',
    API_SITES: {
      normal1: { name: '普通1', api: 'https://n1.example/api' },
      normal2: { name: '普通2', api: 'https://n2.example/api' },
      adult1: { name: '成人1', api: 'https://a1.example/api', adult: true }
    },
    PLAYER_CONFIG: { adFilteringStorage: 'adFilteringEnabled' },
    localStorage: storage,
    setTimeout: () => 1,
    clearTimeout() {},
    document: {
      addEventListener() {},
      getElementById: id => ({
        selectedApiCount,
        yellowFilterToggle: yellowToggle
      }[id] || null),
      querySelector: () => null,
      querySelectorAll: sel => {
        if (sel === '#apiCheckboxes input' || sel === '#apiCheckboxes input[type="checkbox"]') return [normal1Cb, normal2Cb];
        if (sel === '#apiCheckboxes input:checked') return [normal1Cb, normal2Cb].filter(cb => cb.checked);
        return [];
      },
      createElement: tag => createFakeElement(tag)
    },
    window: null
  };
  sandbox.window = { addEventListener() {}, refreshDoubanAdultTagState() {} };
  vm.createContext(sandbox);
  vm.runInContext(await readProjectFile('js/app.js'), sandbox);

  // When #adultdiv is NOT rendered, updateSelectedAPIs retains 'adult1'
  sandbox.updateSelectedAPIs();
  assert.deepEqual(JSON.parse(storage.getItem('selectedAPIs')), ['normal1', 'adult1']);
  assert.equal(selectedApiCount.textContent, '1（已过滤 1 个黄色源）');

  // checkAdultAPIsSelected detects hidden adult1 even without #adultdiv in DOM
  sandbox.checkAdultAPIsSelected();
  assert.match(desc.innerHTML, /已启用过滤/);

  // Turning yellow filter off shows full count
  storage.setItem('yellowFilterEnabled', 'false');
  sandbox.updateSelectedApiCount();
  assert.equal(String(selectedApiCount.textContent), '2');

  // Bulk reset actions clear unrendered hidden adult APIs when #adultdiv is absent
  storage.setItem('yellowFilterEnabled', 'true');
  sandbox.selectAllAPIs(true, true); // 全选普通资源
  assert.deepEqual(JSON.parse(storage.getItem('selectedAPIs')), ['normal1', 'normal2']);

  // Restore hidden adult1 and test 全不选
  storage.setItem('selectedAPIs', JSON.stringify(['normal1', 'adult1']));
  sandbox.setSelectedApiIds(['normal1', 'adult1']);
  sandbox.selectAllAPIs(false); // 全不选
  assert.deepEqual(JSON.parse(storage.getItem('selectedAPIs')), []);

  // Re-add hidden adult1 and confirm 全选 (without excludeAdult) still preserves it
  sandbox.setSelectedApiIds(['normal1', 'adult1']);
  sandbox.selectAllAPIs(true, false);
  assert.deepEqual(JSON.parse(storage.getItem('selectedAPIs')), ['normal1', 'normal2', 'adult1']);
});

test('V29 ui.js clears watchLater and continueWatching on cross-tab localStorage.clear() (key === null)', async () => {
  const storage = createMemoryStorage({
    watchLaterV1: JSON.stringify([{ title: '待看片', year: '2026' }]),
    viewingHistory: JSON.stringify([{ title: '续播片', episodeIndex: 0, playbackPosition: 60, duration: 600 }])
  });
  const watchLater = createFakeElement('section', 'watchLater');
  const watchLaterList = createFakeElement('div', 'watchLaterList');
  const continueWatching = createFakeElement('section', 'continueWatching');
  const continueWatchingList = createFakeElement('div', 'continueWatchingList');
  const resultsArea = createFakeElement('section', 'resultsArea', { classes: ['hidden'] });
  const storageListeners = [];
  const byId = new Map([
    ['watchLater', watchLater],
    ['watchLaterList', watchLaterList],
    ['continueWatching', continueWatching],
    ['continueWatchingList', continueWatchingList],
    ['resultsArea', resultsArea]
  ]);

  const sandbox = {
    console,
    URL,
    localStorage: storage,
    setTimeout: () => 1,
    clearTimeout() {},
    LibreExperience: {
      watchLater: () => JSON.parse(storage.getItem('watchLaterV1') || '[]'),
      unfinishedHistory: records => records,
      removeWatchLater() {}
    },
    window: {
      addEventListener: (type, fn) => {
        if (type === 'storage') storageListeners.push(fn);
      }
    },
    document: {
      body: createFakeElement('body'),
      addEventListener() {},
      getElementById: id => byId.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: tag => createFakeElement(tag)
    }
  };
  sandbox.window.LibreExperience = sandbox.LibreExperience;
  vm.createContext(sandbox);
  vm.runInContext(await readProjectFile('js/ui.js'), sandbox);

  sandbox.renderWatchLater();
  sandbox.renderContinueWatching();
  assert.equal(watchLater.classList.contains('hidden'), false);
  assert.equal(continueWatching.classList.contains('hidden'), false);

  // Cross-tab localStorage.clear() emits StorageEvent with key === null
  storage.clear();
  for (const fn of storageListeners) fn({ key: null });
  assert.equal(watchLater.classList.contains('hidden'), true);
  assert.equal(watchLaterList.children.length, 0);
  assert.equal(continueWatching.classList.contains('hidden'), true);
  assert.equal(continueWatchingList.children.length, 0);
});

// ---------------------------------------------------------------------------
// V30: toggle label[for] & focus ring, .douban-card sync, no max-height clip
// ---------------------------------------------------------------------------
test('V30 accessibility: toggle labels/focus rings, douban-card selector parity, unclipped custom API form', async () => {
  const indexHtml = await readProjectFile('index.html');
  const stylesCss = await readProjectFile('css/styles.css');
  const themeCss = await readProjectFile('css/theme.css');
  const tvModeJs = await readProjectFile('js/tv-mode.js');
  const doubanJs = await readProjectFile('js/douban.js');

  for (const id of ['yellowFilterToggle', 'adFilterToggle', 'doubanToggle']) {
    assert.match(indexHtml, new RegExp(`<label\\s+for="${id}"`), `missing label[for="${id}"]`);
    assert.match(stylesCss, new RegExp(`#${id}:focus-visible\\s*\\+\\s*\\.toggle-bg`), `styles.css missing focus-visible ring for #${id}`);
    assert.match(stylesCss, new RegExp(`#${id}:focus\\s*\\+\\s*\\.toggle-bg`), `styles.css missing focus ring for #${id}`);
    assert.match(themeCss, new RegExp(`#${id}:focus-visible\\s*\\+\\s*\\.toggle-bg`), `theme.css missing focus-visible ring for #${id}`);
    assert.match(themeCss, new RegExp(`html\\.tv-mode #${id}:focus-visible\\s*\\+\\s*\\.toggle-bg`), `theme.css missing tv-mode focus ring for #${id}`);
  }

  assert.equal(/#addCustomApiForm:not\(\.hidden\)\s*\{[^}]*max-height\s*:\s*230px/.test(stylesCss), false);
  assert.match(stylesCss, /#addCustomApiForm:not\(\.hidden\)\s*\{[^}]*max-height:\s*none;/);
  assert.match(tvModeJs, /\[data-douban-card\]/);
  assert.match(themeCss, /html\.tv-mode\s+\[data-douban-card\]:focus/);
  assert.match(themeCss, /html\.tv-mode\s+\.douban-card:focus/);

  // Both renderDoubanCards and renderAdultCards add class "douban-card"
  const container = createFakeElement('div', 'douban-results');
  const createdCards = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    API_SITES: { a1: { name: 'A1', api: 'https://a1.example/api' } },
    localStorage: createMemoryStorage(),
    escapeHtmlAttr: v => String(v),
    normalizeImageUrl: v => String(v || ''),
    setTimeout: () => 1,
    clearTimeout() {},
    document: {
      addEventListener() {},
      getElementById: () => null,
      createDocumentFragment: () => createFakeElement('fragment'),
      createElement: tag => {
        const el = createFakeElement(tag);
        if (tag === 'div') createdCards.push(el);
        return el;
      }
    },
    window: { scrollTo() {} }
  };
  vm.createContext(sandbox);
  vm.runInContext(doubanJs, sandbox);

  sandbox.renderDoubanCards({ subjects: [{ title: '测试电影', rate: '8.5', cover: 'https://img.example/1.jpg', url: 'https://movie.douban.com/1' }] }, container, { checkAvailability: false });
  assert.equal(container.children[0].classList.contains('douban-card'), true);
  assert.equal(container.children[0].dataset.doubanCard, 'true');

  sandbox.renderAdultCards([{ vod_name: '测试项', vod_id: '1', source_code: 'a1', source_name: 'A1', vod_pic: '' }], container);
  assert.equal(container.children[0].classList.contains('douban-card'), true);
  assert.equal(container.children[0].dataset.doubanCard, 'true');
});

// ---------------------------------------------------------------------------
// V31: Clear all local data copy, in-place #tagsGrid update, semantic <a> badge
// ---------------------------------------------------------------------------
test('V31 renames clearCookie button, updates #tagsGrid in place without destroying modal, and renders update badge as <a>', async () => {
  const indexHtml = await readProjectFile('index.html');
  const uiJs = await readProjectFile('js/ui.js');
  const versionCheckJs = await readProjectFile('js/version-check.js');

  assert.equal(indexHtml.includes('清除Cookie'), false);
  assert.match(indexHtml, /onclick="clearLocalStorage\(\)"[^>]*>清除全部本地数据<\/button>/);
  assert.match(uiJs, /确定要清除本站全部本地数据吗？/);
  assert.match(uiJs, /退出登录/);
  assert.equal(uiJs.includes('页面缓存和Cookie已清除'), false);

  // showTagManageModal keeps the exact same modal node across invalid add, valid add, delete, and reset
  const tagsGrid = createFakeElement('div', 'tagsGrid');
  const newTagInput = createFakeElement('input', 'newTagInput');
  const addTagForm = createFakeElement('form', 'addTagForm');
  const resetTagsBtn = createFakeElement('button', 'resetTagsBtn');
  const closeTagModal = createFakeElement('button', 'closeTagModal');
  const body = createFakeElement('body');
  const byId = new Map([
    ['newTagInput', newTagInput],
    ['addTagForm', addTagForm],
    ['resetTagsBtn', resetTagsBtn],
    ['closeTagModal', closeTagModal]
  ]);
  const storage = createMemoryStorage({ userMovieTags: JSON.stringify(['热门', '动作']) });
  const toasts = [];
  const doubanSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    localStorage: storage,
    setTimeout: () => 1,
    clearTimeout() {},
    showToast: (msg, type) => toasts.push({ msg, type }),
    escapeHtmlAttr: v => String(v),
    document: {
      body,
      activeElement: newTagInput,
      addEventListener() {},
      getElementById: id => byId.get(id) || body.children.find(c => c.id === id) || null,
      querySelector: () => null,
      createElement: tag => {
        const el = createFakeElement(tag);
        el._doc = doubanSandbox.document;
        el.querySelector = sel => (sel === '#tagsGrid' ? tagsGrid : null);
        return el;
      }
    },
    window: { scrollTo() {} }
  };
  vm.createContext(doubanSandbox);
  vm.runInContext(await readProjectFile('js/douban.js'), doubanSandbox);
  doubanSandbox.loadUserTags();
  doubanSandbox.showTagManageModal();
  const initialModal = body.children[0];

  // Duplicate tag -> rejected, input preserved, modal NOT recreated
  newTagInput.value = '动作';
  await addTagForm.dispatchEvent('submit');
  assert.equal(body.children[0], initialModal);
  assert.equal(newTagInput.value, '动作');
  assert.match(toasts.at(-1).msg, /已存在/);

  // Forbidden char tag -> rejected, input preserved, modal NOT recreated
  newTagInput.value = '<bad>';
  await addTagForm.dispatchEvent('submit');
  assert.equal(body.children[0], initialModal);
  assert.equal(newTagInput.value, '<bad>');

  // Valid tag -> accepted, input cleared, #tagsGrid updated in place, modal NOT recreated
  newTagInput.value = '科幻新片';
  await addTagForm.dispatchEvent('submit');
  assert.equal(body.children[0], initialModal);
  assert.equal(newTagInput.value, '');
  assert.equal(tagsGrid.children.length, 3);

  // Delete tag -> #tagsGrid updated in place, modal NOT recreated
  const deleteBtn = tagsGrid.children[2].children.find(c => c.tagName === 'BUTTON');
  await deleteBtn.dispatchEvent('click');
  assert.equal(body.children[0], initialModal);
  assert.equal(tagsGrid.children.length, 2);

  // Reset tags -> #tagsGrid updated in place, modal NOT recreated
  await resetTagsBtn.dispatchEvent('click');
  assert.equal(body.children[0], initialModal);
  assert.ok(tagsGrid.children.length > 2);

  // version-check.js uses semantic <a> without 100ms setTimeout span click hack
  assert.equal(versionCheckJs.includes('window.open('), false);
  assert.equal(/setTimeout\([\s\S]*?,\s*100\s*\)/.test(versionCheckJs), false);
  assert.equal(/<span[^>]*>(?:(?!<\/span>)[\s\S])*?发现新版/.test(versionCheckJs), false);
  const appended = [];
  const footerP = { insertAdjacentElement: (_pos, el) => appended.push(el) };
  const vSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    AbortController,
    setTimeout: () => 1,
    clearTimeout() {},
    SITE_CONFIG: { version: '1.9.7' },
    localStorage: createMemoryStorage(),
    document: {
      addEventListener() {},
      getElementById: () => null,
      querySelector: sel => (sel === '.footer p.text-gray-500.text-sm' ? footerP : null),
      createElement: tag => createFakeElement(tag)
    },
    fetch: async url => {
      const target = String(url);
      if (target === '/VERSION.txt') return { ok: true, text: async () => '202612301200\n' };
      return { ok: true, text: async () => '202612311200\n' };
    },
    window: null
  };
  vSandbox.window = vSandbox;
  vm.createContext(vSandbox);
  vm.runInContext(versionCheckJs, vSandbox);
  vSandbox.addVersionInfoToFooter();
  await new Promise(r => setImmediate(r));
  assert.equal(appended.length, 1);
  assert.match(appended[0].innerHTML, /<a\s+href="https:\/\/github\.com\/wxst\/LibreTV\/releases"\s+target="_blank"\s+rel="noopener noreferrer"/);
  assert.match(appended[0].innerHTML, /发现新版[\s\S]*<\/a>/);
});
