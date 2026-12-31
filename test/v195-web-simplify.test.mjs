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
    clear: () => { map.clear(); }
  };
}

function createFakeElement(id = '', initial = {}) {
  const classes = new Set(initial.classes || []);
  const attrs = new Map(Object.entries(initial.attrs || {}));
  const listeners = new Map();
  const el = {
    id,
    tagName: (initial.tagName || 'DIV').toUpperCase(),
    textContent: initial.textContent || '',
    innerHTML: initial.innerHTML || '',
    value: initial.value || '',
    checked: Boolean(initial.checked),
    disabled: Boolean(initial.disabled),
    hidden: Boolean(initial.hidden),
    dataset: { ...(initial.dataset || {}) },
    style: { ...(initial.style || {}) },
    children: [],
    parentNode: null,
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
    setAttribute: (name, value) => { attrs.set(name, String(value)); },
    getAttribute: name => (attrs.has(name) ? attrs.get(name) : null),
    removeAttribute: name => { attrs.delete(name); },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent: async event => {
      const list = listeners.get(event.type) || [];
      for (const fn of list) {
        await fn(event);
      }
    },
    appendChild: child => {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    removeChild: child => {
      const idx = el.children.indexOf(child);
      if (idx >= 0) el.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    remove: () => {
      el.parentNode?.removeChild(el);
    },
    focus: () => {},
    querySelector: () => null,
    querySelectorAll: () => []
  };
  return el;
}

// ---------------------------------------------------------------------------
// 1. config-manager.js: CONFIG_SHAPES covers every allowed key
// ---------------------------------------------------------------------------
test('v1.9.5 config-manager validates all CONFIG_STORAGE_KEYS and rejects malformed values', async () => {
  const sandbox = {
    window: { location: { origin: 'https://tv.example' }, DEFAULT_API_MIGRATION_VERSION: 'v1' },
    console,
    URL,
    sha256: async s => String(s.length)
  };
  vm.runInNewContext(await read('js/config-manager.js'), sandbox);
  const { CONFIG_STORAGE_KEYS, isValidConfigValue, validateAndMigrateConfig } = sandbox.window;

  const validSamples = {
    selectedAPIs: JSON.stringify(['ysgc', 'ffzy']),
    customAPIs: JSON.stringify([{ name: 'c1', url: 'https://api.example/vod', detail: '', isAdult: false }]),
    yellowFilterEnabled: 'true',
    adFilteringEnabled: 'false',
    doubanEnabled: 'true',
    hasInitializedDefaults: 'true',
    defaultApiMigrationVersion: '20261031-sources-v4',
    viewingHistory: JSON.stringify([{ title: 'Film', url: 'player.html?id=1', episodeIndex: 0 }]),
    videoSearchHistory: JSON.stringify(['legacy', { text: 'modern', timestamp: 1700000000000 }]),
    firstRunGuideSeen: '20260511-maintenance',
    sourceHealthReport: JSON.stringify({
      checkedAt: '2026-12-30T10:00:00.000Z',
      sources: [{ id: 'ysgc', status: 'ok' }],
      failedSourceIds: [],
      disabledSourceIds: [],
      summary: { total: 1, ok: 1 }
    }),
    sourceHealthCheckedAt: '2026-12-30T10:00:00.000Z',
    watchLaterV1: JSON.stringify([{ title: 'Later Film', year: '2025' }]),
    userMovieTags: JSON.stringify(['动作']),
    userTvTags: JSON.stringify(['美剧']),
    doubanFilterV1: JSON.stringify({ open: true, movie: { sort: 'S' }, tv: { format: '电视剧' } }),
    autoplayEnabled: 'true',
    danmakuMode: 'dense',
    videoEnhanceMode: 'restore',
    libretvPlaybackRate: '1.5',
    libretvSkipMarks: JSON.stringify({ demo: { enabled: true, intro: 90, outro: 120, savedAt: 1700000000000 } }),
    sourceAutopilotV1: JSON.stringify({ kept: { ysgc: true }, suggestions: ['ffzy'] }),
    sourceHealthHistoryV1: JSON.stringify({ ysgc: [{ day: '2026-12-30', status: 'ok', latencyMs: 120 }] }),
    sourcePlaybackQualityV1: JSON.stringify({ ysgc: [{ at: 1700000000000, started: true, firstFrameMs: 400, stalls: 0 }] }),
    sourceBenchmarkV1: JSON.stringify({
      at: 1700000000000,
      light: false,
      mode: 'manual',
      results: { ysgc: { ok: true, kbps: 1200 } },
      undo: null
    }),
    sourceHostsV1: JSON.stringify({
      'cdn:ffzy-online2.com': 1700000000000,
      'image:lzipic.com.cn': 1700000000000
    })
  };

  for (const key of CONFIG_STORAGE_KEYS) {
    assert.ok(key in validSamples, `missing valid sample for ${key}`);
    assert.equal(isValidConfigValue(key, validSamples[key]), true, `valid sample rejected for ${key}`);
  }

  const migrated = await validateAndMigrateConfig({
    name: 'LibreTV-Settings',
    version: '2.0.0',
    data: validSamples
  });
  assert.equal(migrated.migrationMessages.filter(m => m.startsWith('已跳过')).length, 0);

  const invalidCases = [
    ['yellowFilterEnabled', 'yes'],
    ['adFilteringEnabled', '"true"'],
    ['doubanEnabled', '1'],
    ['autoplayEnabled', '{bad'],
    ['defaultApiMigrationVersion', ''],
    ['firstRunGuideSeen', '   '],
    ['sourceHealthCheckedAt', 'not-a-date'],
    ['danmakuMode', 'extreme'],
    ['videoEnhanceMode', 'ultra4k'],
    ['libretvPlaybackRate', '10'],
    ['libretvPlaybackRate', 'fast'],
    ['doubanFilterV1', '{bad'],
    ['doubanFilterV1', '[]'],
    ['doubanFilterV1', JSON.stringify({ open: 'yes' })],
    ['libretvSkipMarks', JSON.stringify({ demo: { intro: -5 } })],
    ['libretvSkipMarks', JSON.stringify(['nope'])],
    ['sourceHealthReport', JSON.stringify({})],
    ['sourceHealthReport', JSON.stringify({ sources: 'bad' })],
    ['sourceBenchmarkV1', JSON.stringify({ results: 'nope' })],
    ['sourceBenchmarkV1', JSON.stringify({ undo: { selected: [123] } })],
    ['sourceAutopilotV1', JSON.stringify({ suggestions: [1] })],
    ['sourceHealthHistoryV1', JSON.stringify({ ysgc: 'bad' })],
    ['sourcePlaybackQualityV1', JSON.stringify({ ysgc: [42] })],
    ['videoSearchHistory', JSON.stringify([{}])],
    ['watchLaterV1', JSON.stringify([{}])],
    ['customAPIs', JSON.stringify([{ url: 'https://a.example', isAdult: 'yes' }])],
    ['sourceHostsV1', JSON.stringify({ 'bad:ffzy.com': 100 })],
    ['sourceHostsV1', JSON.stringify({ 'cdn:ffzy.com': -1 })],
    ['sourceHostsV1', JSON.stringify({ 'cdn:bad..host': 100 })],
    ['unknownFutureKey', '"anything"']
  ];
  for (const [key, value] of invalidCases) {
    assert.equal(isValidConfigValue(key, value), false, `expected ${key}=${value} to be rejected`);
  }
});

// ---------------------------------------------------------------------------
// 2. ui.js: showImportBox safety, highlight clear, close on success, text-white
// ---------------------------------------------------------------------------
test('v1.9.5 ui.js showImportBox guards empty files, clears drop highlight, closes on success, fixes text-white', async () => {
  const dropZone = createFakeElement('dropZone');
  const fileInput = createFakeElement('ChooseFile');
  const closeBtn = createFakeElement('closeBoxModal');
  const byId = new Map([
    ['dropZone', dropZone],
    ['ChooseFile', fileInput],
    ['closeBoxModal', closeBtn]
  ]);
  const body = createFakeElement('body');
  const uiSandbox = {
    console,
    URL,
    localStorage: createMemoryStorage(),
    setTimeout: () => 1,
    clearTimeout,
    window: { addEventListener() {} },
    document: {
      body,
      addEventListener() {},
      getElementById: id => byId.get(id) || (id === 'showImportBoxModal' ? body.children.find(c => c.id === id) || null : null),
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => createFakeElement()
    }
  };
  vm.createContext(uiSandbox);
  vm.runInNewContext(await read('js/ui.js'), uiSandbox);

  let nextResult = false;
  const received = [];
  uiSandbox.showImportBox(async file => {
    received.push(file);
    return nextResult;
  });

  const modal = body.children[0];
  assert.ok(modal && modal.id === 'showImportBoxModal');
  assert.equal(modal.innerHTML.includes('text-white-900'), false);
  assert.equal(modal.innerHTML.includes('text-white '), true);

  // Dragover adds highlight; empty drop clears highlight and never invokes callback
  await dropZone.dispatchEvent({ type: 'dragover', preventDefault() {} });
  assert.equal(dropZone.classList.contains('border-blue-500'), true);
  await dropZone.dispatchEvent({ type: 'drop', preventDefault() {}, dataTransfer: { files: [] } });
  assert.equal(dropZone.classList.contains('border-blue-500'), false);
  assert.equal(received.length, 0);
  assert.equal(body.children.length, 1);

  // Empty change event ignored
  fileInput.files = [];
  await fileInput.dispatchEvent({ type: 'change' });
  assert.equal(received.length, 0);

  // Failed import keeps modal open
  await dropZone.dispatchEvent({ type: 'drop', preventDefault() {}, dataTransfer: { files: [{ name: 'bad.JSON' }] } });
  await new Promise(r => setImmediate(r));
  assert.equal(received.length, 1);
  assert.equal(body.children.length, 1);

  // Successful import closes modal
  nextResult = true;
  fileInput.files = [{ name: 'OK.JSON' }];
  await fileInput.dispatchEvent({ type: 'change' });
  await new Promise(r => setImmediate(r));
  assert.equal(received.length, 2);
  assert.equal(fileInput.value, '');
  assert.equal(body.children.length, 0);
});

// ---------------------------------------------------------------------------
// 3. ui.js: toast dedupe + max queue cap (3), getSafeHistoryUrl reuse, no showVideoPlayer
// ---------------------------------------------------------------------------
test('v1.9.5 ui.js deduplicates and caps toastQueue, reuses sanitizeHistoryUrl, drops showVideoPlayer fallback', async () => {
  const toast = createFakeElement('toast');
  const toastMessage = createFakeElement('toastMessage');
  const byId = new Map([['toast', toast], ['toastMessage', toastMessage]]);
  const timers = [];
  let sanitizeCalls = 0;

  const uiSandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    AbortController,
    localStorage: createMemoryStorage(),
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    location: { origin: 'https://tv.example', pathname: '/', search: '', assign() {} },
    window: {
      location: { origin: 'https://tv.example', pathname: '/', search: '', assign() {} },
      addEventListener() {},
      sanitizeHistoryUrl: raw => {
        sanitizeCalls++;
        return raw === 'player.html?ok=1' ? raw : '';
      }
    },
    document: {
      body: createFakeElement('body'),
      addEventListener() {},
      getElementById: id => byId.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => createFakeElement()
    }
  };
  vm.createContext(uiSandbox);
  vm.runInContext(await read('js/ui.js'), uiSandbox);

  // Active toast dedupe + queue cap of 3 (evicts oldest pending 'B')
  uiSandbox.showToast('A', 'info');
  uiSandbox.showToast('A', 'error'); // active duplicate ignored
  uiSandbox.showToast('B', 'info');
  uiSandbox.showToast('C', 'info');
  uiSandbox.showToast('C', 'warning'); // queued duplicate ignored
  uiSandbox.showToast('D', 'info');
  uiSandbox.showToast('E', 'info'); // evicts B -> queue is [C, D, E]

  const shown = [toastMessage.textContent];
  while (timers.length > 0) {
    const batch = timers.splice(0);
    for (const timer of batch) timer.fn();
    if (shown.at(-1) !== toastMessage.textContent) shown.push(toastMessage.textContent);
  }
  assert.deepEqual(shown, ['A', 'C', 'D', 'E']);

  // getSafeHistoryUrl delegates to window.sanitizeHistoryUrl
  assert.equal(uiSandbox.getSafeHistoryUrl('player.html?ok=1'), 'player.html?ok=1');
  assert.equal(uiSandbox.getSafeHistoryUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeCalls, 2);

  // playFromHistory catch shows toast instead of calling showVideoPlayer
  let showVideoPlayerCalled = false;
  uiSandbox.showVideoPlayer = () => { showVideoPlayerCalled = true; };
  uiSandbox.window.sanitizeHistoryUrl = () => 'player.html?url=https%3A%2F%2Fcdn.example%2F1.m3u8';
  uiSandbox.localStorage.setItem('currentEpisodeNames', '[]');
  uiSandbox.localStorage.setItem = () => { throw new Error('quota'); };
  await uiSandbox.playFromHistory('player.html?url=https%3A%2F%2Fcdn.example%2F1.m3u8', 'Demo', 0, 0);
  assert.equal(showVideoPlayerCalled, false);
  assert.equal(toastMessage.textContent, '打开播放页失败，请重试');
});

// ---------------------------------------------------------------------------
// 4. password.js: cross-tab storage sync, split crypto/storage error, submit lock
// ---------------------------------------------------------------------------
test('v1.9.5 password.js syncs settingsPasswordV1 across tabs, splits crypto/storage errors, prevents double submit', async () => {
  let throwStorage = false;
  const backing = new Map();
  const storage = {
    getItem: key => (backing.has(key) ? backing.get(key) : null),
    setItem: (key, value) => {
      if (throwStorage) throw new Error('QuotaExceededError');
      backing.set(key, String(value));
    },
    removeItem: key => { backing.delete(key); },
    clear: () => { backing.clear(); }
  };

  const settingsPanel = createFakeElement('settingsPanel', { classes: ['show'], attrs: { 'aria-hidden': 'false' } });
  const statusEl = createFakeElement('settingsPasswordStatus');
  const addBtn = createFakeElement('settingsPasswordAddBtn');
  const changeBtn = createFakeElement('settingsPasswordChangeBtn', { classes: ['hidden'] });
  const removeBtn = createFakeElement('settingsPasswordRemoveBtn', { classes: ['hidden'] });
  const lockBtn = createFakeElement('settingsPasswordLockBtn', { classes: ['hidden'] });
  const spForm = createFakeElement('settingsPasswordForm');
  const spCurrent = createFakeElement('settingsPasswordCurrent', { classes: ['hidden'] });
  const spNew = createFakeElement('settingsPasswordNew', { value: 'secret1' });
  const spConfirm = createFakeElement('settingsPasswordConfirm', { value: 'secret1' });
  const spError = createFakeElement('settingsPasswordFormError', { classes: ['hidden'] });
  const spSave = createFakeElement('settingsPasswordSaveBtn', { textContent: '保存设置密码' });
  const passwordModal = createFakeElement('passwordModal', { classes: ['hidden'], style: { display: 'none' } });
  const passwordInput = createFakeElement('passwordInput');
  const passwordError = createFakeElement('passwordError', { classes: ['hidden'] });
  const passwordCancelBtn = createFakeElement('passwordCancelBtn', { classes: ['hidden'] });

  const byId = new Map([
    ['settingsPanel', settingsPanel],
    ['settingsPasswordStatus', statusEl],
    ['settingsPasswordAddBtn', addBtn],
    ['settingsPasswordChangeBtn', changeBtn],
    ['settingsPasswordRemoveBtn', removeBtn],
    ['settingsPasswordLockBtn', lockBtn],
    ['settingsPasswordForm', spForm],
    ['settingsPasswordCurrent', spCurrent],
    ['settingsPasswordNew', spNew],
    ['settingsPasswordConfirm', spConfirm],
    ['settingsPasswordFormError', spError],
    ['settingsPasswordSaveBtn', spSave],
    ['passwordModal', passwordModal],
    ['passwordInput', passwordInput],
    ['passwordError', passwordError],
    ['passwordCancelBtn', passwordCancelBtn]
  ]);

  const windowListeners = new Map();
  let digestCalls = 0;
  let resolveDigest = null;
  let failDigest = false;
  const fakeCrypto = {
    getRandomValues: arr => arr.fill(0xab),
    subtle: {
      digest: () => {
        digestCalls++;
        if (failDigest) return Promise.reject(new Error('digest unavailable'));
        return new Promise(resolve => {
          resolveDigest = () => resolve(new Uint8Array(32).fill(0x12).buffer);
        });
      }
    }
  };

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Uint8Array, TextEncoder, Promise,
    crypto: fakeCrypto,
    CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    setTimeout: () => 1,
    clearTimeout() {},
    localStorage: storage,
    addEventListener: (type, fn) => {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    showToast() {},
    __ENV__: { PASSWORD_PROTECTED: true, AUTH_MODE: 'session' },
    document: {
      body: createFakeElement('body'),
      getElementById: id => byId.get(id) || null,
      addEventListener() {},
      dispatchEvent() {},
      createElement: tag => createFakeElement(tag)
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) })
  };
  sandbox.window = sandbox;
  vm.runInNewContext(await read('js/password.js'), sandbox);

  // Double-submit guard disables save button and ignores second call while digest is pending
  sandbox.openSettingsPasswordForm('add');
  spNew.value = 'secret1';
  spConfirm.value = 'secret1';
  const firstSubmit = sandbox.submitSettingsPasswordForm({ preventDefault() {} });
  assert.equal(spSave.disabled, true);
  assert.equal(spSave.getAttribute('aria-busy'), 'true');
  await sandbox.submitSettingsPasswordForm({ preventDefault() {} });
  assert.equal(digestCalls, 1);
  resolveDigest();
  await firstSubmit;
  assert.equal(spSave.disabled, false);
  assert.equal(spSave.textContent, '保存设置密码');
  assert.equal(sandbox.hasSettingsPassword(), true);
  assert.equal(sandbox.isSettingsPasswordVerified(), true);

  // Cross-tab modification locks state, closes settings panel & clears form
  settingsPanel.classList.add('show');
  settingsPanel.setAttribute('aria-hidden', 'false');
  spForm.classList.remove('hidden');
  spNew.value = 'typed-secret';
  const newHash = 'cd'.repeat(32);
  backing.set('settingsPasswordV1', JSON.stringify({ v: 1, salt: 'ef'.repeat(16), hash: newHash }));
  for (const fn of windowListeners.get('storage') || []) {
    fn({ key: 'settingsPasswordV1', newValue: backing.get('settingsPasswordV1') });
  }
  assert.equal(sandbox.isSettingsPasswordVerified(), false);
  assert.equal(settingsPanel.classList.contains('show'), false);
  assert.equal(settingsPanel.getAttribute('aria-hidden'), 'true');
  assert.equal(spForm.classList.contains('hidden'), true);
  assert.equal(spNew.value, '');
  assert.match(statusEl.textContent, /已开启设置密码/);

  // Cross-tab removal resets card text and dismisses open settings unlock modal
  sandbox.showSettingsPasswordModal(() => {});
  assert.equal(passwordModal.style.display, 'flex');
  backing.delete('settingsPasswordV1');
  for (const fn of windowListeners.get('storage') || []) {
    fn({ key: 'settingsPasswordV1', newValue: null });
  }
  assert.equal(passwordModal.style.display, 'none');
  assert.match(statusEl.textContent, /当前未设置密码/);

  // Error split: sha256 failure vs localStorage failure
  failDigest = true;
  const cryptoErr = await sandbox.setSettingsPassword('abc123');
  assert.equal(cryptoErr.ok, false);
  assert.match(cryptoErr.error, /加密组件/);

  failDigest = false;
  throwStorage = true;
  const pendingSet = sandbox.setSettingsPassword('abc123');
  resolveDigest();
  const storageErr = await pendingSet;
  assert.equal(storageErr.ok, false);
  assert.match(storageErr.error, /本地存储不可用/);
});

// ---------------------------------------------------------------------------
// 5. app.js: popstate sync, case-insensitive .JSON, URL modal kept on error
// ---------------------------------------------------------------------------
test('v1.9.5 app.js handles popstate without duplicate pushState, accepts .JSON, keeps URL modal on failure', async () => {
  const historyCalls = [];
  const windowListeners = new Map();
  const searchInput = createFakeElement('searchInput');
  const clearSearchInput = createFakeElement('clearSearchInput', { classes: ['hidden'] });
  const results = createFakeElement('results');
  const resultsArea = createFakeElement('resultsArea', { classes: ['hidden'] });
  const doubanArea = createFakeElement('doubanArea');
  const byId = new Map([
    ['searchInput', searchInput],
    ['clearSearchInput', clearSearchInput],
    ['results', results],
    ['resultsArea', resultsArea],
    ['doubanArea', doubanArea]
  ]);
  const urlModalChildren = new Map();
  const configUrlInput = createFakeElement('configUrl', { value: 'https://bad.example/cfg.json' });
  const confirmUrlBtn = createFakeElement('confirmUrlImport');
  const closeUrlBtn = createFakeElement('closeUrlModal');
  const cancelUrlBtn = createFakeElement('cancelUrlImport');
  urlModalChildren.set('configUrl', configUrlInput);
  urlModalChildren.set('confirmUrlImport', confirmUrlBtn);
  urlModalChildren.set('closeUrlModal', closeUrlBtn);
  urlModalChildren.set('cancelUrlImport', cancelUrlBtn);

  const body = createFakeElement('body');
  const toasts = [];
  let importHandler = null;
  let fetchShouldOk = false;

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    AbortController,
    Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
    DEFAULT_SELECTED_APIS: ['ysgc'],
    API_SITES: { ysgc: { name: 'YSGC', api: 'https://ysgc.example/api' } },
    PLAYER_CONFIG: { adFilteringStorage: 'adFilteringEnabled' },
    localStorage: createMemoryStorage({ selectedAPIs: '["ysgc"]', yellowFilterEnabled: 'true' }),
    setTimeout: () => 1,
    clearTimeout() {},
    location: { origin: 'https://tv.example', pathname: '/', search: '', href: 'https://tv.example/' },
    history: {
      state: null,
      pushState: (state, title, url) => { historyCalls.push({ state, title, url }); }
    },
    window: null,
    document: {
      title: '',
      body,
      addEventListener() {},
      getElementById: id => byId.get(id) || urlModalChildren.get(id) || body.children.find(c => c.id === id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: tag => createFakeElement(tag)
    },
    showToast: (msg, type) => toasts.push({ msg, type }),
    showLoading() {},
    hideLoading() {},
    saveSearchHistory() {},
    toggleClearButton() {},
    showImportBox: fn => { importHandler = fn; },
    validateAndMigrateConfig: async () => ({ data: { doubanEnabled: 'true' }, migrationMessages: [] }),
    applyConfigData() {},
    fetch: async () => ({ ok: fetchShouldOk, status: fetchShouldOk ? 200 : 500, text: async () => JSON.stringify({ name: 'LibreTV-Settings', data: {} }) }),
    FileReader: class {
      readAsText(file) {
        this.result = file._content;
        this.onload?.();
      }
    },
    LibreExperience: { groupResults: arr => arr }
  };
  sandbox.window = {
    location: sandbox.location,
    history: sandbox.history,
    addEventListener: (type, fn) => {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(await read('js/app.js'), sandbox);
  assert.equal(typeof sandbox.showVideoPlayer, 'undefined');
  assert.equal(typeof sandbox.closeVideoPlayer, 'undefined');

  sandbox.searchByAPIAndKeyWord = async () => [];
  sandbox.setupEventListeners();

  // popstate to /s=dune runs search without pushState
  sandbox.location.pathname = '/s=dune';
  sandbox.location.search = '';
  for (const fn of windowListeners.get('popstate') || []) {
    fn({ state: { search: 'dune' } });
  }
  await new Promise(r => setImmediate(r));
  assert.equal(searchInput.value, 'dune');
  assert.equal(resultsArea.classList.contains('hidden'), false);
  assert.equal(historyCalls.length, 0);

  // popstate back to / restores home without pushState
  sandbox.location.pathname = '/';
  sandbox.location.search = '';
  for (const fn of windowListeners.get('popstate') || []) {
    fn({ state: null });
  }
  assert.equal(searchInput.value, '');
  assert.equal(resultsArea.classList.contains('hidden'), true);
  assert.equal(historyCalls.length, 0);

  // importConfig accepts uppercase .JSON and returns true
  await sandbox.importConfig();
  const ok = await importHandler({ name: 'BACKUP.JSON', type: '', size: 100, _content: '{"name":"LibreTV-Settings","data":{}}' });
  assert.equal(ok, true);
  const bad = await importHandler({ name: 'BACKUP.TXT', type: 'text/plain', size: 10, _content: '{}' });
  assert.equal(bad, false);

  // importConfigFromUrl keeps modal & URL on failure, closes on success
  await sandbox.importConfigFromUrl();
  assert.equal(body.children.length, 1);
  configUrlInput.value = 'https://cfg.example/settings.json';
  await confirmUrlBtn.dispatchEvent({ type: 'click' });
  assert.equal(body.children.length, 1, 'modal must stay open when URL import fails');
  assert.equal(configUrlInput.value, 'https://cfg.example/settings.json');

  fetchShouldOk = true;
  await confirmUrlBtn.dispatchEvent({ type: 'click' });
  assert.equal(body.children.length, 0, 'modal must close when URL import succeeds');
});

// ---------------------------------------------------------------------------
// 6. api.js: merged special detail handler & preserved INTERCEPTED_API_PATHS
// ---------------------------------------------------------------------------
test('v1.9.5 api.js merges special detail handlers and preserves intercepted API paths', async () => {
  const apiSource = await read('js/api.js');
  assert.match(apiSource, /fetchSpecialSourceDetail/);
  assert.match(apiSource, /new Set\(\['\/api\/search', '\/api\/detail'\]\)/);

  const requestedUrls = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    AbortController,
    Response,
    Request: globalThis.Request,
    setTimeout: () => 1,
    clearTimeout() {},
    PROXY_URL: '/proxy/',
    API_SITES: { ffzy: { name: '非凡', api: 'https://ffzy.example/api', detail: 'https://ffzy.example' } },
    API_CONFIG: { search: { path: '?wd=', headers: {} }, detail: { path: '?ids=', headers: {} } },
    M3U8_PATTERN: /\$https?:\/\/[^"'\s]+?\.m3u8/g,
    fetch: async url => {
      requestedUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        text: async () => '<h1>测试片</h1><div class="sketch">简介</div>$https://cdn.example/20261230/123_abc/index.m3u8$https://cdn.example/20261230/123_abc/index.m3u8'
      };
    }
  };
  sandbox.window = {
    location: { origin: 'https://tv.example' },
    fetch: sandbox.fetch,
    API_SITES: sandbox.API_SITES,
    DEFAULT_SELECTED_APIS: ['ffzy']
  };
  vm.createContext(sandbox);
  vm.runInContext(apiSource, sandbox);

  const ffzyData = JSON.parse(await sandbox.handleSpecialSourceDetail('42', 'ffzy'));
  assert.equal(ffzyData.videoInfo.source_code, 'ffzy');
  assert.equal(ffzyData.videoInfo.source_name, '非凡');
  assert.equal(ffzyData.videoInfo.title, '测试片');
  assert.deepEqual([...ffzyData.episodes], ['https://cdn.example/20261230/123_abc/index.m3u8']);

  const customData = JSON.parse(await sandbox.handleCustomApiSpecialDetail('99', 'https://custom.example'));
  assert.equal(customData.videoInfo.source_code, 'custom');
  assert.equal(customData.videoInfo.source_name, '自定义源');
  assert.deepEqual([...customData.episodes], ['https://cdn.example/20261230/123_abc/index.m3u8']);
  assert.equal(requestedUrls.length, 2);
});

// ---------------------------------------------------------------------------
// 7. HTML / CSS / douban.js cleanup checks
// ---------------------------------------------------------------------------
test('v1.9.5 HTML, CSS and douban.js remove dead styles/elements and reduce TV/mobile paint cost', async () => {
  const [indexHtml, modalsCss, stylesCss, themeCss, doubanJs] = await Promise.all([
    read('index.html'),
    read('css/modals.css'),
    read('css/styles.css'),
    read('css/theme.css'),
    read('js/douban.js')
  ]);

  assert.equal(indexHtml.includes('id="siteStatus"'), false);
  assert.match(indexHtml, /忘记设置密码时，清除本站本地存储即可重置/);

  assert.doesNotMatch(modalsCss, /(^|\s)\.toast\b/m);
  assert.doesNotMatch(stylesCss, /\.controls-locked|#lockToggle/);
  assert.match(stylesCss, /#toast\s*\{/);

  const cardHoverMatch = themeCss.match(/html body \.card-hover\s*\{[^}]*\}/);
  assert.ok(cardHoverMatch, 'card-hover rule must exist');
  assert.equal(cardHoverMatch[0].includes('backdrop-filter'), false);
  assert.match(themeCss, /html\.tv-mode body\.page-bg::before[\s\S]*?filter:\s*none[\s\S]*?animation:\s*none/);
  assert.match(themeCss, /#toast\s*\{/);
  assert.doesNotMatch(themeCss, /\.toggle-bg\.bg-pink-600/);

  assert.doesNotMatch(doubanJs, /toggleBg\.classList|toggleDot\.classList|translate-x-6/);
});
