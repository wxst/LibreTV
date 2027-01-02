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

function parseSimpleSelector(selector) {
  const sel = selector.trim();
  const notMatches = [...sel.matchAll(/:not\(([^)]+)\)/g)].map(m => m[1]);
  const base = sel.replace(/:not\([^)]*\)/g, '');
  const idMatch = base.match(/#([A-Za-z0-9_-]+)/);
  const tagMatch = base.match(/^([A-Za-z][A-Za-z0-9-]*)/);
  const classMatches = [...base.matchAll(/\.([A-Za-z0-9_-]+)/g)].map(m => m[1]);
  const attrMatches = [...base.matchAll(/\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]/g)].map(m => [m[1], m[2]]);
  return {
    id: idMatch ? idMatch[1] : null,
    tag: tagMatch ? tagMatch[1].toUpperCase() : null,
    classes: classMatches,
    attrs: attrMatches,
    nots: notMatches
  };
}

function matchesSimple(el, selector) {
  if (!el || el.nodeType !== 1) return false;
  const spec = parseSimpleSelector(selector);
  if (spec.id && el.id !== spec.id) return false;
  if (spec.tag && el.tagName !== spec.tag) return false;
  for (const cls of spec.classes) {
    if (!el.classList.contains(cls)) return false;
  }
  for (const [attr, expected] of spec.attrs) {
    const val = el.getAttribute(attr);
    if (expected === undefined) {
      if (val === null) return false;
    } else if (val !== expected) {
      return false;
    }
  }
  for (const neg of spec.nots) {
    if (matchesSimple(el, neg)) return false;
  }
  return true;
}

function createMiniElement(tag = 'div', id = '', options = {}) {
  const classes = new Set(options.classes || []);
  const attrs = new Map(Object.entries(options.attrs || {}));
  const listeners = new Map();
  let innerHtmlValue = '';
  const el = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    id,
    name: '',
    type: '',
    value: options.value ?? '',
    checked: Boolean(options.checked),
    disabled: false,
    tabIndex: 0,
    hidden: Boolean(options.hidden),
    textContent: options.textContent ?? '',
    alt: '',
    src: '',
    title: '',
    loading: '',
    referrerPolicy: '',
    style: { ...(options.style || {}) },
    children: [],
    parentNode: null,
    dataset: {},
    isConnected: options.isConnected !== false,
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
      return innerHtmlValue;
    },
    set innerHTML(val) {
      innerHtmlValue = String(val || '');
      el.children = [];
      if (innerHtmlValue.includes('<img')) {
        const img = createMiniElement('img');
        img.setAttribute('data-search-img', 'true');
        img.setAttribute('referrerpolicy', 'no-referrer');
        img._doc = el._doc;
        el.appendChild(img);
      }
    },
    get firstChild() {
      return el.children[0] || null;
    },
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      contains: n => classes.has(n),
      toggle: (n, force) => {
        if (force === undefined) {
          if (classes.has(n)) { classes.delete(n); return false; }
          classes.add(n); return true;
        }
        if (force) classes.add(n);
        else classes.delete(n);
        return Boolean(force);
      }
    },
    setAttribute(name, value) {
      const str = String(value);
      attrs.set(name, str);
      if (name === 'id') el.id = str;
      if (name === 'class') el.className = str;
      if (name === 'title') el.title = str;
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        el.dataset[key] = str;
      }
    },
    getAttribute(name) {
      if (name === 'id') return el.id || null;
      if (name === 'class') return el.className || null;
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        if (Object.prototype.hasOwnProperty.call(el.dataset, key)) return el.dataset[key];
      }
      return attrs.has(name) ? attrs.get(name) : null;
    },
    removeAttribute(name) {
      attrs.delete(name);
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        delete el.dataset[key];
      }
    },
    appendChild(child) {
      if (child.parentNode && child.parentNode !== el) {
        child.parentNode.children = child.parentNode.children.filter(c => c !== child);
      } else if (child.parentNode === el) {
        el.children = el.children.filter(c => c !== child);
      }
      child.parentNode = el;
      child.isConnected = el.isConnected;
      el.children.push(child);
      return child;
    },
    insertBefore(newNode, refNode) {
      if (!refNode) return el.appendChild(newNode);
      if (el._doc && el._doc.activeElement && newNode.contains(el._doc.activeElement)) {
        // Simulate browsers blurring active element on DOM move unless caller restores focus
        el._doc.activeElement = el._doc.body;
      }
      if (newNode.parentNode) {
        newNode.parentNode.children = newNode.parentNode.children.filter(c => c !== newNode);
      }
      const idx = el.children.indexOf(refNode);
      newNode.parentNode = el;
      newNode.isConnected = el.isConnected;
      if (idx === -1) el.children.push(newNode);
      else el.children.splice(idx, 0, newNode);
      return newNode;
    },
    remove() {
      if (el.parentNode) {
        el.parentNode.children = el.parentNode.children.filter(c => c !== el);
        el.parentNode = null;
      }
      el.isConnected = false;
    },
    replaceChildren(...nodes) {
      for (const child of el.children) {
        child.parentNode = null;
        child.isConnected = false;
      }
      el.children = [];
      for (const node of nodes) el.appendChild(node);
    },
    contains(target) {
      if (!target) return false;
      if (target === el) return true;
      return el.children.some(child => child.contains?.(target));
    },
    matches(selector) {
      return selector.split(',').some(part => matchesSimple(el, part));
    },
    querySelectorAll(selector) {
      const results = [];
      const walk = node => {
        for (const child of node.children || []) {
          if (child.matches?.(selector)) results.push(child);
          walk(child);
        }
      };
      walk(el);
      return results;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] || null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners.has(type)) return;
      listeners.set(type, listeners.get(type).filter(item => item !== fn));
    },
    dispatchEvent(event) {
      event.target = event.target || el;
      let stopped = false;
      event.stopPropagation = () => { stopped = true; };
      event.preventDefault = () => { event.defaultPrevented = true; };
      let cursor = el;
      while (cursor && !stopped) {
        for (const fn of listeners.get(event.type) || []) fn(event);
        cursor = cursor.parentNode;
      }
    },
    click() {
      el.onclick?.({ target: el, preventDefault() {}, stopPropagation() {} });
      el.dispatchEvent({ type: 'click', target: el });
    },
    focus() {
      if (el._doc) el._doc.activeElement = el;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
    },
    closest() {
      return null;
    },
    insertAdjacentHTML() {}
  };
  return el;
}

function createMiniDocument(byId = new Map()) {
  const body = createMiniElement('body', 'body');
  const docListeners = new Map();
  const doc = {
    body,
    documentElement: createMiniElement('html', 'html'),
    activeElement: body,
    title: '',
    createElement(tag) {
      const node = createMiniElement(tag);
      node._doc = doc;
      return node;
    },
    createDocumentFragment() {
      const frag = createMiniElement('fragment');
      frag._doc = doc;
      frag.isConnected = true;
      return frag;
    },
    getElementById(id) {
      if (byId.has(id)) {
        const el = byId.get(id);
        return el.isConnected ? el : null;
      }
      const walk = node => {
        if (node.id === id) return node;
        for (const child of node.children || []) {
          const found = walk(child);
          if (found) return found;
        }
        return null;
      };
      return walk(body);
    },
    querySelectorAll(selector) {
      const found = body.querySelectorAll(selector);
      for (const el of byId.values()) {
        if (el.isConnected && !found.includes(el) && el.matches(selector)) {
          found.push(el);
        }
      }
      return found;
    },
    querySelector(selector) {
      return doc.querySelectorAll(selector)[0] || null;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!docListeners.has(type)) return;
      docListeners.set(type, docListeners.get(type).filter(item => item !== fn));
    },
    dispatchEvent(event) {
      for (const fn of docListeners.get(event.type) || []) fn(event);
    }
  };
  body._doc = doc;
  for (const el of byId.values()) el._doc = doc;
  return doc;
}

// ---------------------------------------------------------------------------
// V22: passwordModal z-[10010], CSS fallback, TV activeLayer ordering, logout cancel
// ---------------------------------------------------------------------------
test('V22: passwordModal sits above z-70 dialogs, tv-mode orders dialogs before #modal, logout cancels speed checks', async () => {
  const indexHtml = await readProjectFile('index.html');
  const diagHtml = await readProjectFile('diagnostics.html');
  const stylesCss = await readProjectFile('css/styles.css');

  assert.match(indexHtml, /id="passwordModal"[^>]*z-\[10010\]/);
  assert.doesNotMatch(indexHtml, /id="passwordModal"[^>]*z-\[65\]/);
  assert.match(diagHtml, /id="passwordModal"[^>]*z-\[10010\]/);
  assert.doesNotMatch(diagHtml, /id="passwordModal"[^>]*z-\[65\]/);
  assert.match(stylesCss, /#passwordModal\s*\{[^}]*z-index:\s*10010\s*;/);

  const modal = createMiniElement('div', 'modal');
  const firstRunGuide = createMiniElement('div', 'firstRunGuideModal', { classes: ['first-run-guide'] });
  const messageBox = createMiniElement('div', 'messageBoxModal');
  const importUrlModal = createMiniElement('div', 'importUrlModal');
  const tagManageModal = createMiniElement('div', 'tagManageModal');
  const customDialog = createMiniElement('div', 'customDialog', { attrs: { role: 'dialog' } });
  const passwordModal = createMiniElement('div', 'passwordModal', { classes: ['hidden'] });
  const settingsPanel = createMiniElement('div', 'settingsPanel', { classes: ['show'] });

  const doc = createMiniDocument();
  doc.body.appendChild(settingsPanel);
  doc.body.appendChild(modal);

  const tvSandbox = {
    console,
    navigator: { userAgent: 'Mozilla/5.0' },
    location: { search: '' },
    localStorage: createMemoryStorage(),
    document: doc,
    getComputedStyle: el => ({
      display: el.style.display || (el.classList.contains('hidden') ? 'none' : 'flex'),
      visibility: 'visible'
    }),
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout
  };
  tvSandbox.window = tvSandbox;
  vm.runInNewContext(await readProjectFile('js/tv-mode.js'), tvSandbox);

  const { activeLayer } = tvSandbox.window.TVMode.logic;
  assert.equal(activeLayer(), modal);

  doc.body.appendChild(customDialog);
  assert.equal(activeLayer(), customDialog);

  doc.body.appendChild(tagManageModal);
  assert.equal(activeLayer(), tagManageModal);

  doc.body.appendChild(importUrlModal);
  assert.equal(activeLayer(), importUrlModal);

  doc.body.appendChild(firstRunGuide);
  assert.equal(activeLayer(), firstRunGuide);

  doc.body.appendChild(messageBox);
  assert.equal(activeLayer(), messageBox);

  doc.body.appendChild(passwordModal);
  passwordModal.classList.remove('hidden');
  assert.equal(activeLayer(), passwordModal);

  // Logout aborts both movie source checks and resource switch checks
  const cancelled = [];
  const pwDoc = createMiniDocument(new Map([['passwordModal', createMiniElement('div', 'passwordModal', { classes: ['hidden'] })]]));
  const pwSandbox = {
    console: { log() {}, warn() {}, error() {} },
    Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Uint8Array, TextEncoder, Promise, URLSearchParams,
    crypto: globalThis.crypto,
    CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    setTimeout: () => 1,
    clearTimeout() {},
    localStorage: createMemoryStorage(),
    location: { pathname: '/', search: '' },
    document: pwDoc,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    cancelMovieSourceSpeedChecks: () => cancelled.push('movie'),
    cancelResourceSwitchSpeedChecks: () => cancelled.push('resource')
  };
  pwSandbox.window = pwSandbox;
  vm.runInNewContext(await readProjectFile('js/password.js'), pwSandbox);
  await pwSandbox.logoutPassword({ showModal: false });
  assert.deepEqual(cancelled, ['movie', 'resource']);
});

// ---------------------------------------------------------------------------
// V23: custom API editingCustomApiIndex state machine
// ---------------------------------------------------------------------------
test('V23: custom API edit form resets on +Add and remaps/cancels on delete', async () => {
  const form = createMiniElement('div', 'addCustomApiForm', { classes: ['hidden'] });
  const nameInput = createMiniElement('input', 'customApiName');
  const urlInput = createMiniElement('input', 'customApiUrl');
  const detailInput = createMiniElement('input', 'customApiDetail');
  const isAdultInput = createMiniElement('input', 'customApiIsAdult');
  const btnContainer = createMiniElement('div', 'customApiButtons');
  form.querySelector = sel => (sel === 'div:last-child' ? btnContainer : null);
  const customApisList = createMiniElement('div', 'customApisList');
  const selectedApiCount = createMiniElement('span', 'selectedApiCount');

  const byId = new Map([
    ['addCustomApiForm', form],
    ['customApiName', nameInput],
    ['customApiUrl', urlInput],
    ['customApiDetail', detailInput],
    ['customApiIsAdult', isAdultInput],
    ['customApisList', customApisList],
    ['selectedApiCount', selectedApiCount]
  ]);
  const doc = createMiniDocument(byId);
  const origCreateElement = doc.createElement;
  doc.createElement = tag => {
    const el = origCreateElement(tag);
    const origQS = el.querySelector;
    el.querySelector = sel => (sel === 'input' ? createMiniElement('input') : origQS(sel));
    return el;
  };
  const storage = createMemoryStorage({
    hasInitializedDefaults: 'true',
    yellowFilterEnabled: 'true',
    selectedAPIs: JSON.stringify(['custom_0', 'custom_1']),
    customAPIs: JSON.stringify([
      { name: 'Alpha', url: 'https://alpha.example', detail: '', isAdult: false },
      { name: 'Beta', url: 'https://beta.example', detail: '', isAdult: false }
    ])
  });

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController,
    Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
    DEFAULT_SELECTED_APIS: [],
    API_SITES: {},
    PLAYER_CONFIG: { adFilteringStorage: 'adFilteringEnabled' },
    localStorage: storage,
    document: doc,
    setTimeout: () => 1,
    clearTimeout() {},
    showToast() {},
    escapeHtmlAttr: s => String(s),
    checkAdultAPIsSelected() {},
    updateSelectedAPIs() {},
    location: { origin: 'https://tv.example', pathname: '/', search: '', href: 'https://tv.example/' },
    history: { state: null, pushState() {}, replaceState() {} }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(await readProjectFile('js/app.js'), sandbox);

  // 1) Edit Alpha -> no hardcoded updateCustomApi(0)
  sandbox.editCustomApi(0);
  assert.equal(nameInput.value, 'Alpha');
  assert.equal(form.classList.contains('hidden'), false);
  assert.doesNotMatch(btnContainer.innerHTML, /updateCustomApi\(\d+\)/);
  assert.match(btnContainer.innerHTML, /submitCustomApiForm\(\)/);
  assert.match(btnContainer.innerHTML, /更新/);

  // 2) Clicking +Add resets editing state and inputs, submitting adds Gamma without touching Alpha
  sandbox.showAddCustomApiForm();
  assert.equal(nameInput.value, '');
  assert.equal(urlInput.value, '');
  assert.match(btnContainer.innerHTML, /添加/);
  nameInput.value = 'Gamma';
  urlInput.value = 'https://gamma.example';
  sandbox.submitCustomApiForm();

  let apis = JSON.parse(storage.getItem('customAPIs'));
  assert.deepEqual(apis.map(a => a.name), ['Alpha', 'Beta', 'Gamma']);

  // 3) Edit Alpha (0), then delete Alpha (0) -> exits edit, clears inputs, does not overwrite Beta
  sandbox.editCustomApi(0);
  nameInput.value = 'ShouldNotOverwriteBeta';
  sandbox.removeCustomApi(0);
  assert.equal(form.classList.contains('hidden'), true);
  assert.equal(nameInput.value, '');
  apis = JSON.parse(storage.getItem('customAPIs'));
  assert.deepEqual(apis.map(a => a.name), ['Beta', 'Gamma']);

  // 4) Edit Gamma (index 1), delete Beta (index 0) -> Gamma shifts to 0, submit updates Gamma (not dropped/wrong)
  sandbox.editCustomApi(1);
  nameInput.value = 'GammaUpdated';
  urlInput.value = 'https://gamma-new.example';
  sandbox.removeCustomApi(0);
  assert.equal(form.classList.contains('hidden'), false);
  sandbox.submitCustomApiForm();
  apis = JSON.parse(storage.getItem('customAPIs'));
  assert.deepEqual(apis.map(a => a.name), ['GammaUpdated']);
  assert.equal(apis[0].url, 'https://gamma-new.example');
});

// ---------------------------------------------------------------------------
// V24: streaming search stable data-group-key & incremental DOM update
// ---------------------------------------------------------------------------
test('V24: streaming search updates cards in place by data-group-key, preserves img/focus and action target', async () => {
  const resultsDiv = createMiniElement('div', 'results');
  const resultsCount = createMiniElement('span', 'searchResultsCount');
  const searchProgress = createMiniElement('span', 'searchProgress');
  const filterBar = createMiniElement('div', 'searchFilterBar');
  const modal = createMiniElement('div', 'modal', { classes: ['hidden'] });
  const modalTitle = createMiniElement('h2', 'modalTitle');
  const modalContent = createMiniElement('div', 'modalContent');

  const byId = new Map([
    ['results', resultsDiv],
    ['searchResultsCount', resultsCount],
    ['searchProgress', searchProgress],
    ['searchFilterBar', filterBar],
    ['modal', modal],
    ['modalTitle', modalTitle],
    ['modalContent', modalContent]
  ]);
  const doc = createMiniDocument(byId);
  const watchLaterAdded = [];
  const quickPlayed = [];

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController,
    Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
    DEFAULT_SELECTED_APIS: [],
    API_SITES: {
      srcA: { name: '源A', api: 'https://a.example' },
      srcB: { name: '源B', api: 'https://b.example' }
    },
    PLAYER_CONFIG: { adFilteringStorage: 'adFilteringEnabled' },
    localStorage: createMemoryStorage({ yellowFilterEnabled: 'true' }),
    document: doc,
    setTimeout: () => 1,
    clearTimeout() {},
    showToast() {},
    escapeHtmlAttr: s => String(s),
    normalizeImageUrl: url => String(url || ''),
    location: { origin: 'https://tv.example', pathname: '/', search: '', href: 'https://tv.example/' },
    history: { state: null, pushState() {}, replaceState() {} }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(await readProjectFile('js/quick-play.js'), sandbox);
  vm.runInContext(await readProjectFile('js/experience.js'), sandbox);
  vm.runInContext(await readProjectFile('js/search-filter.js'), sandbox);
  const origAddWatchLater = sandbox.window.LibreExperience.addWatchLater;
  sandbox.window.LibreExperience.addWatchLater = item => {
    watchLaterAdded.push(item);
    return origAddWatchLater(item);
  };
  sandbox.window.QuickPlay.open = req => quickPlayed.push(req);
  vm.runInContext(await readProjectFile('js/app.js'), sandbox);

  const batch1 = [
    { vod_id: '2', vod_name: '三体', vod_year: '2023', type_name: '国产剧', vod_pic: 'https://img.example/santi-b.jpg', source_code: 'srcB', source_name: '源B', vod_remarks: '更新至10集' },
    { vod_id: '9', vod_name: '流浪地球', vod_year: '2019', type_name: '科幻片', vod_pic: 'https://img.example/wandering.jpg', source_code: 'srcA', source_name: '源A', vod_remarks: 'HD' }
  ];
  vm.runInContext(`currentSearchGroups = LibreExperience.groupResults(${JSON.stringify(batch1)}); renderSearchResults('三体', currentSearchGroups, 1, 2);`, sandbox);

  assert.equal(resultsDiv.children.length, 2);
  const santiCard1 = resultsDiv.children.find(el => el.dataset.groupKey === '三体|2023|tv');
  const wanderingCard1 = resultsDiv.children.find(el => el.dataset.groupKey === '流浪地球|2019|movie');
  assert.ok(santiCard1);
  assert.ok(wanderingCard1);
  const santiImg1 = santiCard1.querySelector('img');
  const santiDetailsBtn1 = santiCard1.querySelector('[data-search-action="details"]');
  const wanderingWatchLater1 = wanderingCard1.querySelector('[data-search-action="watch-later"]');
  assert.equal(santiDetailsBtn1.textContent, '详情');
  santiDetailsBtn1.focus();
  assert.equal(doc.activeElement, santiDetailsBtn1);

  // Batch 2 adds another source for 三体 (different cover & sorts ahead) AND prepends a new movie card
  const batch2 = [
    { vod_id: '99', vod_name: '三体', vod_year: '2023', type_name: '国产剧', vod_pic: 'https://img.example/santi-a.jpg', source_code: 'srcA', source_name: '源A', vod_remarks: '1080P' },
    { vod_id: '55', vod_name: '三体', vod_year: '2024', type_name: '国产剧', vod_pic: 'https://img.example/santi-2024.jpg', source_code: 'srcA', source_name: '源A', vod_remarks: '完结' },
    ...batch1
  ];
  vm.runInContext(`currentSearchGroups = LibreExperience.groupResults(${JSON.stringify(batch2)}); renderSearchResults('三体', currentSearchGroups, 2, 2);`, sandbox);

  assert.equal(resultsDiv.children.length, 3);
  const santiCard2 = resultsDiv.children.find(el => el.dataset.groupKey === '三体|2023|tv');
  assert.equal(santiCard2, santiCard1, 'existing card DOM node must be reused');
  assert.equal(santiCard2.querySelector('img'), santiImg1, 'poster img node must be reused');
  assert.equal(santiImg1.src, 'https://img.example/santi-b.jpg', 'existing poster src must not flicker');
  assert.equal(santiCard2.querySelector('[data-search-action="details"]'), santiDetailsBtn1);
  assert.equal(santiDetailsBtn1.textContent, '来源');
  assert.equal(santiCard2.querySelector('[data-search-source-slot]').querySelector('span').textContent, '2 个来源');
  assert.equal(doc.activeElement, santiDetailsBtn1, 'keyboard/TV focus must stay on focused button');

  // Clicking watch-later on 流浪地球 targets 流浪地球 even after group array shifted
  wanderingWatchLater1.click();
  assert.equal(watchLaterAdded.length, 1);
  assert.equal(watchLaterAdded[0].title, '流浪地球');
  assert.equal(watchLaterAdded[0].kind, 'movie');

  // Clicking details on 三体 opens grouped sources modal with both sources
  santiDetailsBtn1.click();
  assert.equal(modal.classList.contains('hidden'), false);
  assert.equal(modalTitle.textContent, '三体');
  assert.equal(modalContent.querySelectorAll('.grouped-source-button').length, 2);

  // Clicking card triggers QuickPlay for 流浪地球
  wanderingCard1.click();
  assert.equal(quickPlayed[0].title, '流浪地球');
});

// ---------------------------------------------------------------------------
// V25: Douban item.type passthrough & normalizeVideoMeta / QuickPlay alignment
// ---------------------------------------------------------------------------
test('V25: Douban preserves item.type for 日综 and media kind guards exclude docs/animation/variety from movie', async () => {
  const doubanResults = createMiniElement('div', 'douban-results');
  const byId = new Map([['douban-results', doubanResults]]);
  const doc = createMiniDocument(byId);
  const origCreate = doc.createElement;
  doc.createElement = tag => {
    const el = origCreate(tag);
    const quickEntryBtn = createMiniElement('button');
    const watchLaterBtn = createMiniElement('button');
    const origQSA = el.querySelectorAll;
    const origQS = el.querySelector;
    el.querySelectorAll = sel => (sel === '[data-quick-entry]' ? [quickEntryBtn] : origQSA(sel));
    el.querySelector = sel => {
      if (sel === '[data-quick-entry]') return quickEntryBtn;
      if (sel === '[data-watch-later]') return watchLaterBtn;
      return origQS(sel);
    };
    return el;
  };
  const origAppend = doubanResults.appendChild;
  doubanResults.appendChild = node => {
    if (node.tagName === 'FRAGMENT') {
      for (const child of [...node.children]) origAppend(child);
      return node;
    }
    return origAppend(node);
  };
  const opened = [];
  const saved = [];
  const checked = [];

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams,
    Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
    localStorage: createMemoryStorage(),
    document: doc,
    setTimeout: () => 1,
    clearTimeout() {},
    showToast() {},
    escapeHtmlAttr: s => String(s),
    normalizeImageUrl: u => String(u || ''),
    isYellowContentFilterEnabled: () => true,
    matchesYellowContent: () => false,
    SourceAvailability: {
      check: req => {
        checked.push(req);
        return Promise.resolve(true);
      },
      coverOf: () => ''
    },
    LibreExperience: { addWatchLater: item => saved.push(item) }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(await readProjectFile('js/douban-filter.js'), sandbox);
  vm.runInContext(await readProjectFile('js/quick-play.js'), sandbox);
  sandbox.window.QuickPlay.open = req => opened.push(req);
  sandbox.QuickPlay = sandbox.window.QuickPlay;
  vm.runInContext(await readProjectFile('js/douban.js'), sandbox);

  // mapRecommend preserves item.type (movie tab 日综 returns type: 'tv')
  const mapped = sandbox.window.DoubanFilter.mapRecommend({
    total: 1,
    items: [
      { type: 'tv', id: '101', title: '日本综艺样本', year: '2026', rating: { value: 8.5 }, pic: { normal: 'https://img.example/v.jpg' }, card_subtitle: '2026 / 日本 / 真人秀' }
    ]
  });
  assert.equal(mapped.subjects[0].type, 'tv');

  // Render under default movie tab; availability, quick play, and watch later must all send kind: 'tv'
  vm.runInContext(`doubanMovieTvCurrentSwitch = 'movie'; renderDoubanCards(${JSON.stringify({ subjects: mapped.subjects })}, document.getElementById('douban-results'));`, sandbox);
  assert.equal(checked[0].kind, 'tv');
  const card = doubanResults.children[0];
  card.querySelector('[data-quick-entry]').click();
  assert.equal(opened[0].kind, 'tv');
  card.querySelector('[data-watch-later]').click();
  assert.equal(saved[0].kind, 'tv');

  // QuickPlay.logic.identity and app.js normalizeVideoMeta must not classify doc/animation/variety as 'movie'
  const { identity, matches } = sandbox.window.QuickPlay.logic;
  for (const typeName of ['纪录片', '记录片', '动画片', '动漫', '日韩综艺', '大陆综艺', '真人秀', '番剧', '晚会', '剧情']) {
    assert.equal(identity({ vod_name: '测试', vod_year: '2026', type_name: typeName }).kind, '', `QuickPlay kind for ${typeName}`);
  }
  assert.equal(identity({ vod_name: '测试', vod_year: '2026', type_name: '剧情片' }).kind, 'movie');
  assert.equal(identity({ vod_name: '测试', vod_year: '2026', type_name: '科幻片' }).kind, 'movie');
  assert.equal(identity({ vod_name: '测试', vod_year: '2026', type_name: '国产剧' }).kind, 'tv');
  assert.equal(identity({ vod_name: '测试', vod_year: '2026', type_name: '短剧' }).kind, 'tv');

  assert.equal(matches({ vod_name: '地球脉动', vod_year: '2026', type_name: '纪录片' }, { title: '地球脉动', year: '2026', kind: 'tv' }), true);
  assert.equal(matches({ vod_name: '日本综艺样本', vod_year: '2026', type_name: '日韩综艺' }, { title: '日本综艺样本', year: '2026', kind: 'tv' }), true);
  assert.equal(matches({ vod_name: '日本综艺样本', vod_year: '2026', type_name: '喜剧片' }, { title: '日本综艺样本', year: '2026', kind: 'tv' }), false);

  // Verify app.js normalizeVideoMeta behaves identically even without QuickPlay
  const appSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL, URLSearchParams, AbortController,
    Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
    DEFAULT_SELECTED_APIS: [],
    API_SITES: {},
    PLAYER_CONFIG: { adFilteringStorage: 'adFilteringEnabled' },
    localStorage: createMemoryStorage(),
    document: createMiniDocument(),
    setTimeout: () => 1,
    clearTimeout() {},
    location: { origin: 'https://tv.example', pathname: '/', search: '', href: 'https://tv.example/' },
    history: { state: null, pushState() {}, replaceState() {} }
  };
  appSandbox.window = appSandbox;
  vm.runInNewContext(await readProjectFile('js/app.js'), appSandbox);
  for (const typeName of ['纪录片', '记录片', '动画片', '动漫', '综艺', '剧情']) {
    assert.equal(appSandbox.normalizeVideoMeta('2026', typeName).kind, '', `normalizeVideoMeta for ${typeName}`);
  }
  assert.equal(appSandbox.normalizeVideoMeta('2026', '剧情片').kind, 'movie');
  assert.equal(appSandbox.normalizeVideoMeta('2026', '欧美剧').kind, 'tv');
});

// ---------------------------------------------------------------------------
// V26: TV Back clicks #closeBoxModal, index-page skipHistory & edit guard, password/douban skip
// ---------------------------------------------------------------------------
test('V26: TV Back uses #closeBoxModal, ?s= uses skipHistory and aborts if user changes input, login skips douban on active search', async () => {
  // 1) TV Back triggers #closeBoxModal.click() instead of raw messageBoxModal.remove()
  const closeBoxModal = createMiniElement('button', 'closeBoxModal');
  const messageBoxModal = createMiniElement('div', 'messageBoxModal');
  messageBoxModal.appendChild(closeBoxModal);
  let closeClicked = false;
  closeBoxModal.addEventListener('click', () => {
    closeClicked = true;
    messageBoxModal.remove();
  });
  const tvDoc = createMiniDocument();
  tvDoc.body.appendChild(messageBoxModal);
  const tvSandbox = {
    console,
    navigator: { userAgent: 'Mozilla/5.0' },
    location: { search: '' },
    localStorage: createMemoryStorage(),
    document: tvDoc,
    getComputedStyle: () => ({ display: 'flex', visibility: 'visible' }),
    setInterval, clearInterval, setTimeout, clearTimeout
  };
  tvSandbox.window = tvSandbox;
  vm.runInNewContext(await readProjectFile('js/tv-mode.js'), tvSandbox);
  assert.equal(tvSandbox.LibreTVBack(), true);
  assert.equal(closeClicked, true);
  assert.equal(messageBoxModal.isConnected, false);

  // 2) index-page.js passes { skipHistory: true } on ?s= and aborts if user edits/clears within 300ms
  const runIndexPage = async (mutateInputBeforeTimer = null) => {
    const searchInput = createMiniElement('input', 'searchInput');
    const byId = new Map([['searchInput', searchInput]]);
    const doc = createMiniDocument(byId);
    const timers = [];
    const searchCalls = [];
    const replaceCalls = [];
    const pushCalls = [];
    const sandbox = {
      console: { log() {}, warn() {}, error() {} },
      URLSearchParams,
      CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
      localStorage: createMemoryStorage({ hasSeenDisclaimer: 'true' }),
      document: doc,
      setTimeout: fn => { timers.push(fn); return timers.length; },
      clearTimeout() {},
      location: { pathname: '/', search: '?s=%E4%B8%89%E4%BD%93', href: 'https://tv.example/?s=%E4%B8%89%E4%BD%93' },
      history: {
        replaceState: (state, title, url) => replaceCalls.push({ state, title, url }),
        pushState: (state, title, url) => pushCalls.push({ state, title, url })
      },
      search: opts => searchCalls.push(opts),
      toggleClearButton() {},
      isAuthReadyForApp: () => true,
      waitForPasswordReady: async () => true
    };
    sandbox.window = sandbox;
    vm.runInNewContext(await readProjectFile('js/index-page.js'), sandbox);
    doc.dispatchEvent({ type: 'DOMContentLoaded' });
    if (mutateInputBeforeTimer) mutateInputBeforeTimer(searchInput);
    for (const fn of timers) fn();
    await new Promise(resolve => setImmediate(resolve));
    return { searchCalls, replaceCalls, pushCalls };
  };

  const untouched = await runIndexPage();
  assert.deepEqual(JSON.parse(JSON.stringify(untouched.searchCalls)), [{ skipHistory: true }]);
  assert.equal(untouched.pushCalls.length, 0);
  assert.equal(untouched.replaceCalls.length, 1);
  assert.equal(untouched.replaceCalls[0].url, '/s=%E4%B8%89%E4%BD%93');

  const cleared = await runIndexPage(input => {
    input.value = '';
    input.dispatchEvent({ type: 'input', target: input });
  });
  assert.equal(cleared.searchCalls.length, 0);
  assert.equal(cleared.replaceCalls.length, 0);

  const edited = await runIndexPage(input => {
    input.value = '流浪地球';
    input.dispatchEvent({ type: 'input', target: input });
  });
  assert.equal(edited.searchCalls.length, 0);
  assert.equal(edited.replaceCalls.length, 0);

  // 3) password.js hidePasswordModal & douban.js passwordVerified skip Douban on active search
  const runHidePasswordCase = async ({ pathname = '/', search = '', inputVal = '', resultsVisible = false, loadDouban = false }) => {
    const doubanArea = createMiniElement('section', 'doubanArea', { classes: ['hidden'] });
    const doubanResults = createMiniElement('div', 'douban-results');
    const resultsArea = createMiniElement('section', 'resultsArea', { classes: resultsVisible ? [] : ['hidden'] });
    const searchInput = createMiniElement('input', 'searchInput', { value: inputVal });
    const passwordModal = createMiniElement('div', 'passwordModal', { style: { display: 'flex' } });
    const byId = new Map([
      ['doubanArea', doubanArea],
      ['douban-results', doubanResults],
      ['resultsArea', resultsArea],
      ['searchInput', searchInput],
      ['passwordModal', passwordModal]
    ]);
    const doc = createMiniDocument(byId);
    let initDoubanCalls = 0;
    let renderRecommendCalls = 0;
    const sandbox = {
      console: { log() {}, warn() {}, error() {} },
      Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Uint8Array, TextEncoder, Promise, URL, URLSearchParams,
      crypto: globalThis.crypto,
      CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
      setTimeout: () => 1,
      clearTimeout() {},
      localStorage: createMemoryStorage({
        doubanEnabled: 'true',
        passwordVerified: JSON.stringify({ verified: true, timestamp: Date.now() })
      }),
      location: { pathname, search },
      document: doc,
      initDouban: () => { initDoubanCalls++; },
      DoubanFilter: {
        readState: () => ({ open: false, movie: {}, tv: {} }),
        buildTagUrl: () => 'https://m.douban.com/rexxar/api/v2/subject/recent_hot/movie'
      },
      fetch: async () => { renderRecommendCalls++; return { ok: true, json: async () => ({ items: [], total: 0 }) }; },
      __ENV__: { PASSWORD_PROTECTED: true }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(await readProjectFile('js/password.js'), sandbox);
    if (loadDouban) {
      vm.runInContext(await readProjectFile('js/douban.js'), sandbox);
      doc.dispatchEvent({ type: 'passwordVerified' });
    } else {
      sandbox.hidePasswordModal();
    }
    return { doubanHidden: doubanArea.classList.contains('hidden'), initDoubanCalls, renderRecommendCalls };
  };

  for (const opts of [
    { search: '?s=%E4%B8%89%E4%BD%93' },
    { pathname: '/s=%E4%B8%89%E4%BD%93' },
    { inputVal: '三体' },
    { resultsVisible: true }
  ]) {
    const pwRes = await runHidePasswordCase(opts);
    assert.equal(pwRes.doubanHidden, true);
    assert.equal(pwRes.initDoubanCalls, 0);
    const dbRes = await runHidePasswordCase({ ...opts, loadDouban: true });
    assert.equal(dbRes.doubanHidden, true);
    assert.equal(dbRes.renderRecommendCalls, 0);
  }

  const homeCase = await runHidePasswordCase({});
  assert.equal(homeCase.doubanHidden, false);
  assert.equal(homeCase.initDoubanCalls, 1);

  const homeDouban = await runHidePasswordCase({ loadDouban: true });
  assert.equal(homeDouban.doubanHidden, false);

  // 4) Already logged in / direct ?s= or /s= load: initDouban() skips initial show/fetch; returning home restores it
  const runInitDoubanEntryCase = async ({ pathname = '/', search = '', useWaitForPasswordReady = true }) => {
    const doubanArea = createMiniElement('section', 'doubanArea', { classes: ['hidden'] });
    const doubanResults = createMiniElement('div', 'douban-results');
    const doubanToggle = createMiniElement('input', 'doubanToggle');
    const resultsArea = createMiniElement('section', 'resultsArea', { classes: ['hidden'] });
    const searchInput = createMiniElement('input', 'searchInput', { value: '' });
    const byId = new Map([
      ['doubanArea', doubanArea],
      ['douban-results', doubanResults],
      ['doubanToggle', doubanToggle],
      ['resultsArea', resultsArea],
      ['searchInput', searchInput]
    ]);
    const doc = createMiniDocument(byId);
    let fetchCalls = 0;
    const sandbox = {
      console: { log() {}, warn() {}, error() {} },
      AbortController,
      PROXY_URL: '/proxy/',
      Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise, URL, URLSearchParams,
      CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
      setTimeout: () => 1,
      clearTimeout() {},
      scrollTo() {},
      localStorage: createMemoryStorage({ doubanEnabled: 'true' }),
      location: { pathname, search },
      document: doc,
      isPasswordRequired: () => false,
      isPasswordProtected: () => true,
      isPasswordVerified: () => true,
      DoubanFilter: {
        readState: () => ({ open: false, movie: {}, tv: {} }),
        buildTagUrl: () => 'https://m.douban.com/rexxar/api/v2/subject/recent_hot/movie'
      },
      fetch: async () => { fetchCalls++; return { ok: true, json: async () => ({ items: [], total: 0 }) }; }
    };
    if (useWaitForPasswordReady) {
      sandbox.waitForPasswordReady = async () => true;
    }
    sandbox.window = sandbox;
    vm.runInNewContext(await readProjectFile('js/douban.js'), sandbox);
    sandbox.initDouban();
    await new Promise(resolve => setImmediate(resolve));
    const initialHidden = doubanArea.classList.contains('hidden');
    const initialFetchCalls = fetchCalls;
    // Simulate returning home via resetSearchArea() calling updateDoubanVisibility() before pushState('/')
    resultsArea.classList.add('hidden');
    searchInput.value = '';
    sandbox.updateDoubanVisibility();
    return {
      initialHidden,
      initialFetchCalls,
      restoredHidden: doubanArea.classList.contains('hidden'),
      restoredFetchCalls: fetchCalls
    };
  };

  for (const opts of [
    { search: '?s=%E4%B8%89%E4%BD%93', useWaitForPasswordReady: true },
    { pathname: '/s=%E4%B8%89%E4%BD%93', useWaitForPasswordReady: true },
    { search: '?s=%E4%B8%89%E4%BD%93', useWaitForPasswordReady: false },
    { pathname: '/s=%E4%B8%89%E4%BD%93', useWaitForPasswordReady: false }
  ]) {
    const res = await runInitDoubanEntryCase(opts);
    assert.equal(res.initialHidden, true, `initDouban should keep doubanArea hidden for ${JSON.stringify(opts)}`);
    assert.equal(res.initialFetchCalls, 0, `initDouban should skip douban fetch for ${JSON.stringify(opts)}`);
    assert.equal(res.restoredHidden, false, `updateDoubanVisibility should restore doubanArea when returning home for ${JSON.stringify(opts)}`);
    assert.equal(res.restoredFetchCalls, 1, `returning home should load douban once for ${JSON.stringify(opts)}`);
  }
});
