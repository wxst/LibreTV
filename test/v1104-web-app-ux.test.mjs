import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = relPath => fs.readFile(path.join(ROOT, relPath), 'utf8');

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
    clear: () => { map.clear(); },
    snapshot: () => Object.fromEntries(map.entries())
  };
}

function createFakeElement(tag = 'div', id = '', initial = {}) {
  const classes = new Set(initial.classes || []);
  const attrs = new Map(Object.entries(initial.attrs || {}));
  const listeners = new Map();
  let innerHtmlValue = initial.innerHTML || '';
  const el = {
    id,
    tagName: tag.toUpperCase(),
    textContent: initial.textContent || '',
    value: initial.value ?? '',
    checked: Boolean(initial.checked),
    disabled: Boolean(initial.disabled),
    hidden: Boolean(initial.hidden),
    inert: Boolean(initial.inert),
    selected: Boolean(initial.selected),
    dataset: { ...(initial.dataset || {}) },
    style: { ...(initial.style || {}) },
    children: [],
    parentNode: null,
    get innerHTML() { return innerHtmlValue; },
    set innerHTML(val) {
      innerHtmlValue = String(val ?? '');
      if (innerHtmlValue === '') el.children = [];
    },
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      contains: name => classes.has(name),
      toggle: (name, force) => {
        const next = force === undefined ? !classes.has(name) : Boolean(force);
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      }
    },
    setAttribute: (name, value) => {
      const str = String(value);
      attrs.set(name, str);
      if (name === 'id') el.id = str;
      if (name === 'inert') el.inert = true;
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        el.dataset[camel] = str;
      }
    },
    getAttribute: name => (attrs.has(name) ? attrs.get(name) : null),
    removeAttribute: name => {
      attrs.delete(name);
      if (name === 'inert') el.inert = false;
    },
    appendChild: child => {
      if (!child) return child;
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    append: (...nodes) => { nodes.forEach(n => el.appendChild(n)); },
    replaceChildren: (...nodes) => {
      el.children = [];
      nodes.forEach(n => el.appendChild(n));
    },
    insertBefore: (node, ref) => {
      node.parentNode = el;
      const idx = ref ? el.children.indexOf(ref) : -1;
      if (idx >= 0) el.children.splice(idx, 0, node);
      else el.children.push(node);
      return node;
    },
    remove: () => {
      if (!el.parentNode) return;
      const idx = el.parentNode.children.indexOf(el);
      if (idx >= 0) el.parentNode.children.splice(idx, 1);
      el.parentNode = null;
    },
    contains: target => {
      let cur = target;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    closest: selector => {
      let cur = el;
      while (cur) {
        if (selector === '.douban-card' && cur.classList?.contains('douban-card')) return cur;
        if (selector === 'div' && cur.tagName === 'DIV') return cur;
        if (selector === 'a' && cur.tagName === 'A') return cur;
        if (selector === 'button' && cur.tagName === 'BUTTON') return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent: async (type, event = {}) => {
      const ev = { target: el, preventDefault() {}, stopPropagation() {}, ...event };
      for (const fn of listeners.get(type) || []) {
        await fn(ev);
      }
    },
    click: () => el.dispatchEvent('click'),
    querySelector: sel => el.querySelectorAll(sel)[0] || null,
    querySelectorAll: sel => {
      const out = [];
      const visit = node => {
        for (const child of node.children || []) {
          if (matchesSimpleSelector(child, sel)) out.push(child);
          visit(child);
        }
      };
      visit(el);
      return out;
    },
    focus() { el._focused = true; },
    get options() { return el.tagName === 'SELECT' ? el.children.filter(c => c.tagName === 'OPTION') : undefined; }
  };
  return el;
}

function matchesSimpleSelector(el, sel) {
  if (!sel) return false;
  if (sel === 'small') return el.tagName === 'SMALL';
  if (sel === 'span') return el.tagName === 'SPAN';
  if (sel === 'h3') return el.tagName === 'H3';
  if (sel === 'img') return el.tagName === 'IMG';
  if (sel === 'input') return el.tagName === 'INPUT';
  if (sel === '[data-filter-kind]') return el.getAttribute('data-filter-kind') !== null || 'filterKind' in el.dataset;
  if (sel === '[data-search-badges]') return el.getAttribute('data-search-badges') !== null;
  if (sel === '[data-search-version]') return el.getAttribute('data-search-version') !== null;
  if (sel === '[data-search-source-slot]') return el.getAttribute('data-search-source-slot') !== null;
  if (sel === '[data-search-action="details"]') return el.getAttribute('data-search-action') === 'details';
  if (sel === '[data-search-action="watch-later"]') return el.getAttribute('data-search-action') === 'watch-later';
  if (sel === '[data-search-cover]') return el.getAttribute('data-search-cover') !== null;
  const selAttrMatch = sel.match(/^select\[data-filter-key="([^"]+)"\]$/);
  if (selAttrMatch) return el.tagName === 'SELECT' && (el.dataset.filterKey === selAttrMatch[1] || el.getAttribute('data-filter-key') === selAttrMatch[1]);
  const badgeMatch = sel.match(/^\[data-search-badge="([^"]+)"\]$/);
  if (badgeMatch) return el.getAttribute('data-search-badge') === badgeMatch[1];
  if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
  return false;
}

function createDoc(byId = new Map()) {
  const domReadyListeners = [];
  const docListeners = new Map();
  const body = createFakeElement('body');
  const doc = {
    body,
    title: '',
    activeElement: null,
    addEventListener: (type, fn) => {
      if (type === 'DOMContentLoaded') domReadyListeners.push(fn);
      else {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      }
    },
    triggerDOMContentLoaded: () => domReadyListeners.forEach(fn => fn()),
    getElementById: id => byId.get(id) || null,
    querySelector: sel => {
      if (sel === '#settingsPanel.show') {
        const el = byId.get('settingsPanel');
        return el?.classList.contains('show') ? el : null;
      }
      if (sel === 'button[onclick="toggleSettings(event)"]') return null;
      if (sel === 'button[onclick="toggleHistory(event)"]') return null;
      return null;
    },
    querySelectorAll: () => [],
    createElement: tag => createFakeElement(tag),
    createTextNode: text => ({ nodeType: 3, nodeValue: String(text) }),
    createDocumentFragment: () => createFakeElement('fragment')
  };
  return doc;
}

// ---------------------------------------------------------------------------
// 1. P2 #20: Drawer inert & visibility hidden + index.html theme-color intact
// ---------------------------------------------------------------------------
test('v1.10.4 P2 #20: drawers toggle inert on open/close, init inert on DOMContentLoaded, and CSS hides visibility', async () => {
  const css = await read('css/styles.css');
  const indexHtml = await read('index.html');
  const uiJs = await read('js/ui.js');

  assert.match(indexHtml, /<meta name="theme-color" content="#0f1622">/, 'theme-color must remain unchanged for integration step');
  assert.match(indexHtml, /id="historyPanel"[^>]*aria-hidden="true"\s+inert>/);
  assert.doesNotMatch(indexHtml, /id="historyPanel"[^>]*transition-transform/);
  assert.doesNotMatch(indexHtml, /id="historyPanel"[^>]*duration-300/);
  assert.match(indexHtml, /id="settingsPanel"[^>]*aria-hidden="true"\s+inert>/);

  assert.match(css, /\.settings-panel\s*\{[^}]*visibility:\s*hidden;[^}]*visibility 0s linear 0\.3s/);
  assert.match(css, /\.settings-panel\.show\s*\{[^}]*visibility:\s*visible;[^}]*visibility 0s linear 0s/);
  assert.match(css, /\.history-panel\s*\{[^}]*visibility:\s*hidden;[^}]*visibility 0s linear 0\.3s/);
  assert.match(css, /\.history-panel\.show\s*\{[^}]*visibility:\s*visible;[^}]*visibility 0s linear 0s/);

  const settingsPanel = createFakeElement('div', 'settingsPanel', { classes: ['settings-panel'], attrs: { 'aria-hidden': 'true' } });
  const historyPanel = createFakeElement('div', 'historyPanel', { classes: ['history-panel'], attrs: { 'aria-hidden': 'true' } });
  const doc = createDoc(new Map([
    ['settingsPanel', settingsPanel],
    ['historyPanel', historyPanel]
  ]));
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    localStorage: createMemoryStorage(),
    document: doc,
    window: { addEventListener() {} }
  };
  sandbox.window.document = doc;
  vm.createContext(sandbox);
  vm.runInContext(uiJs, sandbox);

  doc.triggerDOMContentLoaded();
  assert.equal(settingsPanel.inert, true);
  assert.equal(settingsPanel.getAttribute('inert'), '');
  assert.equal(historyPanel.inert, true);
  assert.equal(historyPanel.getAttribute('inert'), '');

  sandbox.window.openSettingsPanel();
  assert.equal(settingsPanel.classList.contains('show'), true);
  assert.equal(settingsPanel.getAttribute('aria-hidden'), 'false');
  assert.equal(settingsPanel.inert, false);
  assert.equal(settingsPanel.getAttribute('inert'), null);
  assert.equal(historyPanel.inert, true);

  sandbox.window.openHistoryPanel();
  assert.equal(historyPanel.classList.contains('show'), true);
  assert.equal(historyPanel.inert, false);
  assert.equal(settingsPanel.classList.contains('show'), false);
  assert.equal(settingsPanel.inert, true);

  sandbox.window.closeHistoryPanel();
  assert.equal(historyPanel.inert, true);
  assert.equal(historyPanel.getAttribute('aria-hidden'), 'true');
});

// ---------------------------------------------------------------------------
// 2. P2 #23 & UX C#5: ui.js isPasswordRequired() checks + Chinese source names
// ---------------------------------------------------------------------------
test('v1.10.4 P2 #23 & UX C#5: ui.js blocks when isPasswordRequired() is true and resolves source names', async () => {
  const historyList = createFakeElement('div', 'historyList');
  const historyPanel = createFakeElement('div', 'historyPanel');
  const storage = createMemoryStorage({
    videoSearchHistory: JSON.stringify([{ text: '三体', timestamp: 1 }]),
    viewingHistory: JSON.stringify([
      { title: '片1', url: 'player.html?id=1', sourceName: 'ysgc', episodeIndex: 0, timestamp: Date.now() },
      { title: '片2', url: 'player.html?id=2', sourceName: 'custom_0', episodeIndex: 0, timestamp: Date.now() },
      { title: '片3', url: 'player.html?id=3', sourceName: 'unknown_src', episodeIndex: 0, timestamp: Date.now() },
      { title: '片4', url: 'player.html?id=4', sourceName: '', episodeIndex: 0, timestamp: Date.now() }
    ])
  });
  let modalCalls = 0;
  let required = true;
  const doc = createDoc(new Map([
    ['historyList', historyList],
    ['historyPanel', historyPanel]
  ]));
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    SEARCH_HISTORY_KEY: 'videoSearchHistory',
    localStorage: storage,
    document: doc,
    escapeHtmlAttr: v => String(v ?? ''),
    inlineJsArg: v => JSON.stringify(String(v ?? '')),
    showToast() {},
    showPasswordModal: () => { modalCalls += 1; },
    window: {
      addEventListener() {},
      isPasswordRequired: () => required,
      isPasswordProtected: () => false,
      isPasswordVerified: () => true,
      API_SITES: { ysgc: { name: '影视工厂' } },
      getCustomApiInfo: idx => (idx === '0' ? { name: '我的私有源' } : null)
    }
  };
  sandbox.window.showPasswordModal = sandbox.showPasswordModal;
  sandbox.window.document = doc;
  vm.createContext(sandbox);
  vm.runInContext(await read('js/ui.js'), sandbox);

  sandbox.clearSearchHistory();
  sandbox.toggleHistory();
  sandbox.addToViewingHistory({ title: 'X', url: 'player.html?id=9' });
  assert.equal(modalCalls, 3);
  assert.notEqual(storage.getItem('videoSearchHistory'), null);
  assert.equal(historyPanel.classList.contains('show'), false);

  required = false;
  sandbox.loadViewingHistory();
  assert.match(historyList.innerHTML, /<span class="history-source">影视工厂<\/span>/);
  assert.match(historyList.innerHTML, /<span class="history-source">我的私有源<\/span>/);
  assert.match(historyList.innerHTML, /<span class="history-source">unknown_src<\/span>/);
  assert.match(historyList.innerHTML, /<span class="history-source">未知来源<\/span>/);
});

// ---------------------------------------------------------------------------
// 3. P2 #21 + UX C#6 + Douban switch deduplication
// ---------------------------------------------------------------------------
test('v1.10.4 douban.js: watch-later refreshes list, empty cover uses placeholder (no src=""), movie/tv switch toggles cleanly', async () => {
  const container = createFakeElement('div', 'douban-results');
  const movieToggle = createFakeElement('button', 'douban-movie-toggle', { classes: ['bg-pink-600', 'text-white'] });
  const tvToggle = createFakeElement('button', 'douban-tv-toggle', { classes: ['text-gray-300'] });
  const doubanTags = createFakeElement('div', 'douban-tags');
  const doc = createDoc(new Map([
    ['douban-results', container],
    ['douban-movie-toggle', movieToggle],
    ['douban-tv-toggle', tvToggle],
    ['douban-tags', doubanTags]
  ]));
  const origCreate = doc.createElement;
  doc.createElement = tag => {
    const el = origCreate(tag);
    if (tag === 'div') {
      const watchLaterBtn = createFakeElement('button');
      const quickBtn = createFakeElement('button');
      const origQS = el.querySelector;
      const origQSA = el.querySelectorAll;
      el.querySelector = sel => (sel === '[data-watch-later]' ? watchLaterBtn : origQS(sel));
      el.querySelectorAll = sel => (sel === '[data-quick-entry]' ? [quickBtn] : origQSA(sel));
    }
    return el;
  };
  const origAppend = container.appendChild;
  container.appendChild = node => {
    if (node.tagName === 'FRAGMENT') {
      for (const child of node.children) origAppend(child);
      return node;
    }
    return origAppend(node);
  };

  let watchLaterRenders = 0;
  const added = [];
  const recommended = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    API_SITES: { a1: { name: 'A1', api: 'https://a1.example/api' } },
    localStorage: createMemoryStorage({ doubanEnabled: 'false' }),
    escapeHtmlAttr: v => String(v ?? ''),
    normalizeImageUrl: v => String(v || ''),
    createImagePlaceholder: text => `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(text)}`,
    showToast() {},
    setTimeout: () => 1,
    clearTimeout() {},
    LibreExperience: { addWatchLater: item => added.push(item) },
    document: doc,
    window: {
      scrollTo() {},
      renderWatchLater: () => { watchLaterRenders += 1; }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(await read('js/douban.js'), sandbox);
  sandbox.renderRecommend = (tag, size, start) => { recommended.push({ tag, size, start }); };

  sandbox.renderDoubanCards({
    subjects: [
      { title: '无图电影', rate: '8.0', cover: '', url: 'https://movie.douban.com/1' },
      { title: '有图电影', rate: '8.5', cover: 'https://img.example/ok.jpg', url: 'https://movie.douban.com/2' }
    ]
  }, container, { checkAvailability: false });

  assert.doesNotMatch(container.children[0].innerHTML, /<img[^>]*src=""/);
  assert.match(container.children[0].innerHTML, /data:image\/svg\+xml;charset=UTF-8,/);
  assert.match(container.children[1].innerHTML, /src="https:\/\/img\.example\/ok\.jpg"/);

  await container.children[0].querySelector('[data-watch-later]').click();
  assert.equal(added.length, 1);
  assert.equal(watchLaterRenders, 1);

  sandbox.renderAdultCards([{ vod_name: '成人测试', vod_id: '1', source_code: 'a1', source_name: 'A1', vod_pic: '' }], container);
  assert.doesNotMatch(container.children[0].innerHTML, /<img[^>]*src=""/);
  assert.match(container.children[0].innerHTML, /data:image\/svg\+xml;charset=UTF-8,/);

  // Also test fallback when createImagePlaceholder is missing (minimal VM)
  delete sandbox.createImagePlaceholder;
  sandbox.renderAdultCards([{ vod_name: '无占位函数', vod_id: '2', source_code: 'a1', source_name: 'A1', vod_pic: '' }], container);
  assert.doesNotMatch(container.children[0].innerHTML, /<img[^>]*src=""/);
  assert.match(container.children[0].innerHTML, /暂无封面/);

  // Symmetric movie/tv switch delegated to switchDoubanKind
  sandbox.localStorage.setItem('doubanEnabled', 'true');
  sandbox.renderDoubanMovieTvSwitch();
  await tvToggle.click();
  assert.equal(tvToggle.classList.contains('bg-pink-600'), true);
  assert.equal(movieToggle.classList.contains('bg-pink-600'), false);
  assert.equal(recommended.length, 1);

  await movieToggle.click();
  assert.equal(movieToggle.classList.contains('bg-pink-600'), true);
  assert.equal(tvToggle.classList.contains('bg-pink-600'), false);
  assert.equal(recommended.length, 2);
});

// ---------------------------------------------------------------------------
// 4. P2 #22: #searchFilterBar skips rebuild when only counts change
// ---------------------------------------------------------------------------
test('v1.10.4 P2 #22: renderSearchFilterBar updates counts in place without rebuilding DOM', async () => {
  const bar = createFakeElement('div', 'searchFilterBar');
  let innerHtmlWrites = 0;
  let storedHtml = '';
  const allChip = createFakeElement('button', '', { attrs: { 'data-filter-kind': '' } });
  const allSmall = createFakeElement('small', '', { textContent: '1' });
  allChip.appendChild(allSmall);
  const movieChip = createFakeElement('button', '', { attrs: { 'data-filter-kind': '电影' } });
  const movieSmall = createFakeElement('small', '', { textContent: '1' });
  movieChip.appendChild(movieSmall);
  const yearSelect = createFakeElement('select', '', { attrs: { 'data-filter-key': 'year' } });
  const yearAllOpt = createFakeElement('option', '', { value: '', textContent: '全部年份' });
  const year2024Opt = createFakeElement('option', '', { value: '2024', textContent: '2024（1）' });
  yearSelect.append(yearAllOpt, year2024Opt);
  bar.append(allChip, movieChip, yearSelect);

  Object.defineProperty(bar, 'innerHTML', {
    get: () => storedHtml,
    set: val => { innerHtmlWrites += 1; storedHtml = String(val); }
  });

  const doc = createDoc(new Map([['searchFilterBar', bar]]));
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController,
    Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
    DEFAULT_SELECTED_APIS: [],
    API_SITES: {},
    PLAYER_CONFIG: { adFilteringStorage: 'adFilteringEnabled' },
    localStorage: createMemoryStorage(),
    document: doc,
    escapeHtmlAttr: s => String(s),
    setTimeout: () => 1,
    clearTimeout() {},
    location: { origin: 'https://tv.example', pathname: '/', search: '', href: 'https://tv.example/' },
    history: { state: null, pushState() {}, replaceState() {} }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(await read('js/search-filter.js'), sandbox);
  vm.runInContext(await read('js/app.js'), sandbox);

  const g1 = [[{ vod_name: 'A', vod_year: '2024', type_name: '剧情片', vod_area: '大陆' }]];
  const g2 = [
    [{ vod_name: 'A', vod_year: '2024', type_name: '剧情片', vod_area: '大陆' }],
    [{ vod_name: 'B', vod_year: '2024', type_name: '动作片', vod_area: '大陆' }]
  ];
  const g3 = [
    ...g2,
    [{ vod_name: 'C', vod_year: '2025', type_name: '动作片', vod_area: '大陆' }]
  ];

  sandbox.renderSearchFilterBar(g1);
  assert.equal(innerHtmlWrites, 1);

  // Only counts changed -> must NOT rewrite innerHTML, must update count labels in place
  sandbox.renderSearchFilterBar(g2);
  assert.equal(innerHtmlWrites, 1);
  assert.equal(allSmall.textContent, '2');
  assert.equal(movieSmall.textContent, '2');
  assert.equal(year2024Opt.textContent, '2024（2）');
  assert.equal(yearAllOpt.textContent, '全部年份');

  // Structural option added (new year 2025) -> rebuilds once
  sandbox.renderSearchFilterBar(g3);
  assert.equal(innerHtmlWrites, 2);
});

// ---------------------------------------------------------------------------
// 5. P2 #24 (a/b/c/d) + P2 #21 (app.js) + saveCustomApi / SourceUtils reuse
// ---------------------------------------------------------------------------
test('v1.10.4 P2 #24a/b: selectAllAPIs(false) clears custom sources and removeCustomApi remaps custom_k indices', async () => {
  const builtinCb = createFakeElement('input', 'api_ysgc', { checked: true, attrs: { type: 'checkbox' }, dataset: { api: 'ysgc' } });
  const customCb0 = createFakeElement('input', 'custom_api_0', { checked: true, attrs: { type: 'checkbox' }, dataset: { customIndex: '0' } });
  const customCb1 = createFakeElement('input', 'custom_api_1', { checked: true, attrs: { type: 'checkbox' }, dataset: { customIndex: '1' } });
  const selectedApiCount = createFakeElement('span', 'selectedApiCount');
  const customApisList = createFakeElement('div', 'customApisList');
  const form = createFakeElement('div', 'addCustomApiForm', { classes: ['hidden'] });
  const nameInput = createFakeElement('input', 'customApiName');
  const urlInput = createFakeElement('input', 'customApiUrl');
  const detailInput = createFakeElement('input', 'customApiDetail');
  const isAdultInput = createFakeElement('input', 'customApiIsAdult');

  const doc = createDoc(new Map([
    ['selectedApiCount', selectedApiCount],
    ['customApisList', customApisList],
    ['addCustomApiForm', form],
    ['customApiName', nameInput],
    ['customApiUrl', urlInput],
    ['customApiDetail', detailInput],
    ['customApiIsAdult', isAdultInput]
  ]));
  const origCreate = doc.createElement;
  doc.createElement = tag => {
    const el = origCreate(tag);
    const origQS = el.querySelector;
    el.querySelector = sel => (sel === 'input' ? createFakeElement('input') : origQS(sel));
    return el;
  };
  doc.querySelectorAll = sel => {
    if (sel === '#apiCheckboxes input' || sel === '#apiCheckboxes input[type="checkbox"]') return [builtinCb];
    if (sel === '#customApisList input[type="checkbox"]') return [customCb0, customCb1];
    if (sel === '#customApisList input:checked') return [customCb0, customCb1].filter(c => c.checked);
    return [];
  };

  const storage = createMemoryStorage({
    hasInitializedDefaults: 'true',
    yellowFilterEnabled: 'true',
    selectedAPIs: JSON.stringify(['ysgc', 'custom_0', 'custom_1']),
    customAPIs: JSON.stringify([
      { name: 'Zero', url: 'https://zero.example', detail: '', isAdult: false },
      { name: 'One', url: 'https://one.example', detail: '', isAdult: false }
    ]),
    sourceHealthHistoryV1: JSON.stringify({ ysgc: [{ status: 'ok' }], custom_0: [{ status: 'fail' }], custom_1: [{ status: 'ok' }] }),
    sourcePlaybackQualityV1: JSON.stringify({ custom_0: [{ started: false }], custom_1: [{ started: true }] }),
    sourceSpeedCache: JSON.stringify({ custom_0: 100, custom_1: 900 }),
    sourceHealthReport: JSON.stringify({
      sources: [{ id: 'custom_0', status: 'fail' }, { id: 'custom_1', status: 'ok' }, { id: 'ysgc', status: 'ok' }],
      failedSourceIds: ['custom_0'],
      disabledSourceIds: ['custom_1']
    }),
    sourceAutopilotV1: JSON.stringify({
      kept: { custom_0: true, custom_1: true },
      dismissed: { custom_1: 12345 },
      disabled: { custom_0: { at: 1, reason: 'err', replacement: 'custom_1' }, custom_1: { at: 2, reason: 'slow', replacement: 'custom_0' } },
      suggestions: ['custom_0', 'custom_1', 'ysgc']
    }),
    sourceBenchmarkV1: JSON.stringify({
      results: { custom_0: { ok: false }, custom_1: { ok: true, kbps: 1200 } },
      undo: { selected: ['custom_0', 'custom_1', 'ysgc'] }
    }),
    viewingHistory: JSON.stringify([
      { title: 'Deleted', sourceName: 'custom_0', sourceCode: 'custom_0', showIdentifier: 'custom_0_10', url: 'player.html?source=custom_0&source_code=custom_0&id=10' },
      { title: 'DeletedByUrlOnly', sourceName: '未知', sourceCode: '', showIdentifier: 'x_11', url: 'player.html?id=11&source=custom_0&source_code=custom_0' },
      { title: 'Shifted', sourceName: 'custom_1', sourceCode: 'custom_1', showIdentifier: 'custom_1_20', url: 'player.html?source=custom_1&source_code=custom_1&id=20' },
      { title: 'MalformedCustom', sourceName: 'custom_1abc', sourceCode: 'custom_1abc', showIdentifier: 's_25', url: 'player.html?id=25' },
      { title: 'Builtin', sourceName: 'ysgc', sourceCode: 'ysgc', showIdentifier: 'ysgc_30', url: 'player.html?source=ysgc&id=30' }
    ]),
    watchLaterV1: JSON.stringify([
      { title: 'L0', source: 'custom_0', id: '10' },
      { title: 'L1', source: 'custom_1', id: '20' }
    ])
  });

  let readJsonCalls = 0;
  let detailParamCalls = 0;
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
    SourceUtils: {
      readJson: (k, fb) => {
        readJsonCalls += 1;
        const raw = storage.getItem(k);
        return raw ? JSON.parse(raw) : fb;
      }
    },
    getDetailApiParamsForSource: code => {
      detailParamCalls += 1;
      return code === 'ysgc' ? '&source=ysgc' : '';
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(await read('js/app.js'), sandbox);
  assert.ok(readJsonCalls >= 2, 'readStoredArray should delegate to SourceUtils.readJson');
  assert.equal(sandbox.movieDetailParams('ysgc'), '&source=ysgc');
  assert.ok(detailParamCalls >= 1);
  assert.throws(() => sandbox.movieDetailParams('custom_99'), /自定义API配置无效/);

  // 全不选 must uncheck #customApisList checkboxes and clear custom_* from selectedAPIs
  sandbox.selectAllAPIs(false);
  assert.equal(builtinCb.checked, false);
  assert.equal(customCb0.checked, false);
  assert.equal(customCb1.checked, false);
  assert.deepEqual(JSON.parse(storage.getItem('selectedAPIs')), []);

  // Re-select custom_0 & custom_1, then remove custom_0
  sandbox.setSelectedApiIds(['ysgc', 'custom_0', 'custom_1']);
  sandbox.removeCustomApi(0);
  assert.deepEqual(JSON.parse(storage.getItem('selectedAPIs')), ['ysgc', 'custom_0']);
  assert.deepEqual(Object.keys(JSON.parse(storage.getItem('sourceHealthHistoryV1'))).sort(), ['custom_0', 'ysgc']);
  assert.deepEqual(JSON.parse(storage.getItem('sourceHealthHistoryV1')).custom_0, [{ status: 'ok' }]);
  assert.deepEqual(JSON.parse(storage.getItem('sourcePlaybackQualityV1')), { custom_0: [{ started: true }] });
  assert.deepEqual(JSON.parse(storage.getItem('sourceSpeedCache')), { custom_0: 900 });
  const report = JSON.parse(storage.getItem('sourceHealthReport'));
  assert.deepEqual(report.sources.map(s => s.id), ['custom_0', 'ysgc']);
  assert.deepEqual(report.failedSourceIds, []);
  assert.deepEqual(report.disabledSourceIds, ['custom_0']);
  const auto = JSON.parse(storage.getItem('sourceAutopilotV1'));
  assert.deepEqual(auto.kept, { custom_0: true });
  assert.deepEqual(auto.dismissed, { custom_0: 12345 });
  assert.deepEqual(auto.disabled, { custom_0: { at: 2, reason: 'slow', replacement: '' } });
  assert.deepEqual(auto.suggestions, ['custom_0', 'ysgc']);
  const bench = JSON.parse(storage.getItem('sourceBenchmarkV1'));
  assert.deepEqual(bench.results, { custom_0: { ok: true, kbps: 1200 } });
  assert.deepEqual(bench.undo.selected, ['custom_0', 'ysgc']);
  const history = JSON.parse(storage.getItem('viewingHistory'));
  assert.equal(history.length, 3);
  assert.equal(history[0].sourceName, 'custom_0');
  assert.equal(history[0].sourceCode, 'custom_0');
  assert.equal(history[0].showIdentifier, 'custom_0_20');
  assert.equal(history[0].url, 'player.html?source=custom_0&source_code=custom_0&id=20');
  assert.equal(history[1].sourceName, 'custom_1abc');
  const later = JSON.parse(storage.getItem('watchLaterV1'));
  assert.deepEqual(later, [
    { title: 'L0', source: '', id: '' },
    { title: 'L1', source: 'custom_0', id: '20' }
  ]);
  assert.equal(typeof sandbox.addCustomApi, 'function');
  assert.equal(typeof sandbox.updateCustomApi, 'function');
  assert.equal(typeof sandbox.saveCustomApi, 'function');
});

test('v1.10.4 P2 #24c/d & P2 #21: yellowFilter re-filters live results, in-flight search stays searching, watchLater refreshes', async () => {
  const yellowWrap = createFakeElement('div');
  const yellowInner = createFakeElement('div');
  const yellowToggle = createFakeElement('input', 'yellowFilterToggle', { checked: false });
  yellowInner.appendChild(yellowToggle);
  yellowWrap.appendChild(yellowInner);
  const searchInput = createFakeElement('input', 'searchInput', { value: '测试' });
  const apiCheckboxes = createFakeElement('div', 'apiCheckboxes');
  const resultsArea = createFakeElement('section', 'resultsArea', { classes: ['hidden'] });
  const results = createFakeElement('div', 'results');
  const resultsCount = createFakeElement('span', 'searchResultsCount');
  const searchProgress = createFakeElement('span', 'searchProgress');
  const filterBar = createFakeElement('div', 'searchFilterBar');
  const doc = createDoc(new Map([
    ['yellowFilterToggle', yellowToggle],
    ['searchInput', searchInput],
    ['apiCheckboxes', apiCheckboxes],
    ['resultsArea', resultsArea],
    ['results', results],
    ['searchResultsCount', resultsCount],
    ['searchProgress', searchProgress],
    ['searchFilterBar', filterBar]
  ]));
  const origCreate = doc.createElement;
  doc.createElement = tag => {
    const el = origCreate(tag);
    const origQS = el.querySelector;
    el.querySelector = sel => (sel === 'input' ? createFakeElement('input') : origQS(sel));
    return el;
  };

  const storage = createMemoryStorage({
    hasInitializedDefaults: 'true',
    yellowFilterEnabled: 'false',
    selectedAPIs: JSON.stringify(['fast', 'slow', 'doneEmpty'])
  });

  const deferreds = {};
  const makeDeferred = () => {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
  };
  deferreds.fast = makeDeferred();
  deferreds.slow = makeDeferred();
  deferreds.doneEmpty = makeDeferred();

  let watchLaterRenders = 0;
  function FakeHTMLInputElement() {}
  Object.defineProperty(FakeHTMLInputElement.prototype, 'value', {
    get() { return this._v ?? ''; },
    set(v) { this._v = v; },
    configurable: true
  });
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController,
    HTMLInputElement: FakeHTMLInputElement,
    Event: class { constructor(type) { this.type = type; } },
    Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
    DEFAULT_SELECTED_APIS: [],
    DEFAULT_API_MIGRATION_KEY: 'defaultApiMigrationVersion',
    DEFAULT_API_MIGRATION_VERSION: '20261031-sources-v4',
    HIDE_BUILTIN_ADULT_APIS: false,
    API_SITES: {
      fast: { name: '快源' },
      slow: { name: '慢源' },
      doneEmpty: { name: '空源' }
    },
    PLAYER_CONFIG: { adFilteringStorage: 'adFilteringEnabled' },
    localStorage: storage,
    document: doc,
    setTimeout: () => 1,
    clearTimeout() {},
    showToast() {},
    showLoading() {},
    hideLoading() {},
    saveSearchHistory() {},
    renderSearchHistory() {},
    escapeHtmlAttr: s => String(s),
    normalizeImageUrl: s => String(s || ''),
    renderWatchLater: () => { watchLaterRenders += 1; },
    searchByAPIAndKeyWord: async (apiId, _q, onBatch) => {
      const batch = await deferreds[apiId].promise;
      if (batch.length) onBatch(batch);
      return batch;
    },
    location: { origin: 'https://tv.example', pathname: '/', search: '', href: 'https://tv.example/' },
    history: { state: null, pushState() {}, replaceState() {} }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(await read('js/quick-play.js'), sandbox);
  vm.runInContext(await read('js/experience.js'), sandbox);
  vm.runInContext(await read('js/search-filter.js'), sandbox);
  vm.runInContext(await read('js/app.js'), sandbox);
  doc.triggerDOMContentLoaded();
  searchInput.value = '测试';

  const searchPromise = sandbox.search({ skipHistory: true });
  deferreds.fast.resolve([
    { vod_id: '1', vod_name: '普通电影', vod_year: '2025', type_name: '动作片', source_code: 'fast', source_name: '快源' },
    { vod_id: '2', vod_name: '伦理片测试', vod_year: '2025', type_name: '伦理片', source_code: 'fast', source_name: '快源' }
  ]);
  deferreds.doneEmpty.resolve([]);
  await new Promise(r => setImmediate(r));

  // During in-flight search: 'slow' must be 'searching', 'doneEmpty' must be 'missing'
  const { session } = sandbox.createMovieSourceSession('1', '普通电影', 'fast');
  const byCode = Object.fromEntries(session.entries.map(e => [e.sourceCode, e.status]));
  assert.equal(byCode.fast, 'pending');
  assert.equal(byCode.doneEmpty, 'missing');
  assert.equal(byCode.slow, 'searching');

  // Cancelling search mid-flight keeps 'doneEmpty' as 'missing' and 'slow' as 'searching'
  sandbox.cancelActiveSearch();
  sandbox.window.cancelMovieSourceSpeedChecks();
  const afterCancel = sandbox.createMovieSourceSession('1', '普通电影', 'fast').session;
  const cancelByCode = Object.fromEntries(afterCancel.entries.map(e => [e.sourceCode, e.status]));
  assert.equal(cancelByCode.doneEmpty, 'missing');
  assert.equal(cancelByCode.slow, 'searching');

  deferreds.slow.resolve([]);
  await searchPromise;
  // Also verify newly selected source after search completed stays 'searching'
  sandbox.setSelectedApiIds(['fast', 'slow', 'doneEmpty', 'lateAdded']);
  sandbox.window.cancelMovieSourceSpeedChecks();
  const afterLateAdd = sandbox.createMovieSourceSession('1', '普通电影', 'fast').session;
  const lateByCode = Object.fromEntries(afterLateAdd.entries.map(e => [e.sourceCode, e.status]));
  assert.equal(lateByCode.doneEmpty, 'missing');
  assert.equal(lateByCode.lateAdded, 'searching');
  sandbox.setSelectedApiIds(['fast', 'slow', 'doneEmpty']);
  assert.equal(resultsCount.textContent, '2');

  // Toggle yellow filter ON -> adult item removed immediately from current results
  yellowToggle.checked = true;
  await yellowToggle.dispatchEvent('change');
  assert.equal(resultsCount.textContent, '1');

  // Toggle yellow filter OFF -> adult item restored from rawSearchResults
  yellowToggle.checked = false;
  await yellowToggle.dispatchEvent('change');
  assert.equal(resultsCount.textContent, '2');

  // saveSearchResultForLater refreshes #watchLater immediately
  sandbox.saveSearchResultForLater(0);
  assert.equal(watchLaterRenders, 1);
});

// ---------------------------------------------------------------------------
// 6. UX C#5/C#7: sourceHostsV1 config-manager, collapsible <details>, dead config cleanup
// ---------------------------------------------------------------------------
test('v1.10.4 UX C#5/C#7 & cleanup: config-manager sourceHostsV1, index.html <details>, config.js dead constants removed', async () => {
  const cmSandbox = {
    window: { location: { origin: 'https://tv.example' }, DEFAULT_API_MIGRATION_VERSION: 'v1' },
    console,
    URL,
    sha256: async s => String(s.length)
  };
  vm.runInNewContext(await read('js/config-manager.js'), cmSandbox);
  const { CONFIG_STORAGE_KEYS, isValidConfigValue, validateAndMigrateConfig } = cmSandbox.window;

  assert.equal(CONFIG_STORAGE_KEYS.includes('sourceHostsV1'), true);
  assert.equal(CONFIG_STORAGE_KEYS.includes('settingsPasswordV1'), false);
  assert.equal(isValidConfigValue('sourceHostsV1', JSON.stringify({ 'cdn:ffzy-online2.com': 1700000000000, 'image:lzipic.com.cn': 0 })), true);
  assert.equal(isValidConfigValue('sourceHostsV1', JSON.stringify({ 'bad:ffzy.com': 100 })), false);
  assert.equal(isValidConfigValue('sourceHostsV1', JSON.stringify({ 'cdn:bad..host': 100 })), false);
  assert.equal(isValidConfigValue('sourceHostsV1', JSON.stringify({ 'cdn:ffzy.com': -1 })), false);
  assert.equal(isValidConfigValue('sourceHostsV1', JSON.stringify({ 'cdn:ffzy.com': '100' })), false);
  assert.equal(isValidConfigValue('sourceHostsV1', '[]'), false);

  const migrated = await validateAndMigrateConfig({
    name: 'LibreTV-Settings',
    version: '2.0.0',
    data: {
      sourceHostsV1: JSON.stringify({ 'cdn:a.example': 1000 }),
      settingsPasswordV1: JSON.stringify({ v: 1, salt: 'aa', hash: 'bb' })
    }
  });
  assert.equal('sourceHostsV1' in migrated.data, true);
  assert.equal('settingsPasswordV1' in migrated.data, false);

  const indexHtml = await read('index.html');
  assert.match(indexHtml, /<details class="lt-card lt-card-details">\s*<summary class="lt-card-summary" tabindex="0">\s*<span class="lt-card-title"[^>]*>自定义API<\/span>\s*<\/summary>/);
  assert.match(indexHtml, /<details class="lt-card lt-card-details">\s*<summary class="lt-card-summary" tabindex="0">\s*<span class="lt-card-title"[^>]*>路由器直连规则<\/span>\s*<\/summary>/);
  assert.match(indexHtml, /<details class="lt-card lt-card-details">\s*<summary class="lt-card-summary" tabindex="0">\s*<span class="lt-card-title"[^>]*>设置密码<\/span>\s*<\/summary>/);
  assert.equal(/<details[^>]*\bopen\b[^>]*class="lt-card lt-card-details"/.test(indexHtml), false);
  assert.equal(/<details class="lt-card lt-card-details"[^>]*\bopen\b/.test(indexHtml), false);
  assert.doesNotMatch(indexHtml, /<summary[^>]*>(?:(?!<\/summary>)[\s\S])*?<button/i);
  for (const id of ['customApisList', 'addCustomApiForm', 'customApiName', 'customApiUrl', 'customApiDetail', 'customApiIsAdult', 'settingsPasswordStatus', 'settingsPasswordForm']) {
    assert.match(indexHtml, new RegExp(`id="${id}"`), `missing ${id}`);
  }
  assert.match(indexHtml, /onclick="showClashRules\(\)"/);

  const configJs = await read('js/config.js');
  for (const dead of ['HOPLAYER_URL', 'CUSTOM_PLAYER_URL', 'ERROR_MESSAGES', 'SECURITY_CONFIG']) {
    assert.equal(configJs.includes(dead), false, `dead symbol ${dead} should be removed from js/config.js`);
  }
  assert.match(configJs, /const PLAYER_CONFIG = \{\s*adFilteringStorage: 'adFilteringEnabled'/);
  assert.match(configJs, /window\.createImagePlaceholder = createImagePlaceholder;/);
});
