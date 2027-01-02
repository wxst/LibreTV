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
    setItem: (key, value) => map.set(String(key), String(value)),
    removeItem: key => map.delete(key),
    clear: () => map.clear(),
    key: i => [...map.keys()][i] ?? null,
    get length() { return map.size; }
  };
}

function createEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(event.type) || [])]) {
        fn(event);
      }
      return true;
    }
  };
}

async function loadConfigSandbox(locationUrl = 'https://tv.example/') {
  const parsed = new URL(locationUrl);
  const src = await read('js/config.js');
  const loc = {
    href: parsed.href,
    origin: parsed.origin,
    pathname: parsed.pathname,
    search: parsed.search,
    hash: parsed.hash
  };
  const sandbox = {
    URL,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    localStorage: createMemoryStorage(),
    location: loc,
    document: { baseURI: parsed.href },
    console
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox;
}

test('v1.10.15 SourceUtils getAppBasePath, resolveAppPath, PROXY_URL, parseProxyUrl, isSameOriginAuthUrl, isElementVisible', async () => {
  const rootCtx = await loadConfigSandbox('https://tv.example/');
  const { SourceUtils } = rootCtx.window;

  for (const input of ['/', '/index.html', '/player.html', '/watch/', '/watch', '/s=foo', 'https://tv.example/s=%E4%B8%89%E4%BD%93']) {
    assert.equal(SourceUtils.getAppBasePath(input), '/', `root base mismatch for ${input}`);
  }
  assert.equal(rootCtx.window.PROXY_URL, '/proxy/');
  assert.equal(SourceUtils.resolveAppPath('proxy/', '/'), '/proxy/');
  assert.equal(SourceUtils.resolveAppPath('api/auth/status', '/'), '/api/auth/status');
  assert.equal(SourceUtils.resolveAppPath('player.html', '/'), '/player.html');
  assert.equal(SourceUtils.resolveAppPath('', '/'), '/');
  assert.equal(SourceUtils.resolveAppPath('./service-worker.js', '/index.html'), '/service-worker.js');

  for (const input of [
    '/libretv/',
    '/libretv',
    '/libretv/index.html',
    '/libretv/player.html',
    '/libretv/watch/',
    '/libretv/watch',
    '/libretv/s=foo',
    'https://tv.example/libretv/s=matrix?x=1'
  ]) {
    assert.equal(SourceUtils.getAppBasePath(input), '/libretv/', `subpath base mismatch for ${input}`);
  }
  assert.equal(SourceUtils.getAppBasePath('/a/b/libretv/player.html'), '/a/b/libretv/');
  assert.equal(SourceUtils.resolveAppPath('proxy/', '/libretv'), '/libretv/proxy/');
  assert.equal(SourceUtils.resolveAppPath('api/auth/status', '/libretv/s=foo'), '/libretv/api/auth/status');
  assert.equal(SourceUtils.resolveAppPath('player.html', '/libretv/watch/'), '/libretv/player.html');
  assert.equal(SourceUtils.resolveAppPath('', '/libretv/'), '/libretv/');

  const subCtx = await loadConfigSandbox('https://tv.example/libretv/index.html');
  assert.equal(subCtx.window.PROXY_URL, '/libretv/proxy/');
  const encoded = encodeURIComponent('https://cdn.example/video.m3u8');
  assert.equal(subCtx.window.SourceUtils.parseProxyUrl(`/libretv/proxy/${encoded}`).targetUrl, 'https://cdn.example/video.m3u8');
  assert.equal(subCtx.window.SourceUtils.parseProxyUrl(`https://other.example/libretv/proxy/${encoded}`), null);
  assert.equal(subCtx.window.SourceUtils.isSameOriginAuthUrl('/libretv/api/auth/status'), true);
  assert.equal(subCtx.window.SourceUtils.isSameOriginAuthUrl(`/libretv/proxy/${encoded}`), true);
  assert.equal(subCtx.window.SourceUtils.isSameOriginAuthUrl('https://other.example/libretv/api/auth/status'), false);

  assert.equal(typeof SourceUtils.isElementVisible, 'function');
  assert.equal(SourceUtils.isElementVisible(null), false);
  assert.equal(SourceUtils.isElementVisible({ hidden: true, style: {}, classList: createClassList() }), false);
  assert.equal(SourceUtils.isElementVisible({ hidden: false, style: { display: 'none' }, classList: createClassList() }), false);
  assert.equal(SourceUtils.isElementVisible({ hidden: false, style: { display: 'flex' }, classList: createClassList(['hidden']) }), true);
  assert.equal(SourceUtils.isElementVisible({ hidden: false, style: {}, classList: createClassList(['hidden']) }), false);
  assert.equal(SourceUtils.isElementVisible({ hidden: false, style: {}, classList: createClassList() }), true);
});

test('v1.10.15 manifest.json uses relative paths and service-worker.js respects subpath scope', async () => {
  const [manifestRaw, swSource] = await Promise.all([
    read('manifest.json'),
    read('service-worker.js')
  ]);
  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.id, './');
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.scope, './');
  for (const icon of manifest.icons) {
    assert.ok(icon.src.startsWith('./image/'), `expected relative icon path, got ${icon.src}`);
  }

  const cachedUrls = [];
  const cacheStore = new Map();
  const mockCache = {
    async addAll(list) {
      cachedUrls.push(...list);
      for (const item of list) cacheStore.set(item, { url: item, ok: true });
    },
    async add(item) {
      cachedUrls.push(item);
      cacheStore.set(item, { url: item, ok: true });
    },
    async match(key) {
      return cacheStore.get(key) || null;
    },
    async put() {}
  };
  const listeners = new Map();
  const sandbox = {
    URL,
    caches: { open: async () => mockCache, keys: async () => [] },
    self: {
      location: { origin: 'https://tv.example', href: 'https://tv.example/libretv/service-worker.js' },
      registration: { scope: 'https://tv.example/libretv/' },
      addEventListener: (type, fn) => listeners.set(type, fn),
      clients: { claim: async () => {} },
      skipWaiting: async () => {}
    },
    fetch: async () => { throw new Error('offline'); },
    Response: { error: () => ({ ok: false, error: true }) }
  };
  vm.createContext(sandbox);
  vm.runInContext(swSource, sandbox);

  let installPromise;
  listeners.get('install')({ waitUntil: p => { installPromise = p; } });
  await installPromise;
  assert.ok(cachedUrls.includes('/libretv/offline.html'));
  assert.ok(cachedUrls.includes('/libretv/manifest.json'));
  assert.ok(cachedUrls.includes('/libretv/image/logo.png'));

  assert.equal(sandbox.isNetworkOnlyRequest({ url: 'https://tv.example/libretv/api/auth/status', destination: '' }), true);
  assert.equal(sandbox.isNetworkOnlyRequest({ url: 'https://tv.example/libretv/proxy/abc', destination: '' }), true);
  assert.equal(sandbox.isNetworkOnlyRequest({ url: 'https://tv.example/libretv/download/LibreTV.apk', destination: '' }), true);
  assert.equal(sandbox.isNetworkOnlyRequest({ url: 'https://tv.example/libretv/version.txt', destination: '' }), true);
  assert.equal(sandbox.isDynamicEnvRequest({ url: 'https://tv.example/libretv/' }), true);
  assert.equal(sandbox.isDynamicEnvRequest({ url: 'https://tv.example/libretv' }), true);
  assert.equal(sandbox.isDynamicEnvRequest({ url: 'https://tv.example/libretv/s=matrix' }), true);
  assert.equal(sandbox.isVersionedAppAsset({ url: 'https://tv.example/libretv/js/app.js' }), true);
  assert.equal(sandbox.isVersionedAppAsset({ url: 'https://tv.example/libretv/about.html' }), true);
  assert.equal(sandbox.isLongLivedAsset({ url: 'https://tv.example/libretv/image/logo.png' }), true);
  assert.equal(sandbox.isLongLivedAsset({ url: 'https://tv.example/libretv/libs/hls.min.js' }), true);

  const fallback = await sandbox.networkFirst({
    url: 'https://tv.example/libretv/player.html',
    mode: 'navigate'
  });
  assert.equal(fallback.url, '/libretv/offline.html');
});

test('v1.10.15 pwa-register.js resolves SW under subpath and rewrites root home links', async () => {
  const src = await read('js/pwa-register.js');
  const docTarget = createEventTarget();
  const winTarget = createEventTarget();
  const rewritten = [];
  const homeLink = { setAttribute: (k, v) => rewritten.push([k, v]) };
  let registeredUrl = '';

  const sandbox = {
    URL,
    console,
    document: {
      readyState: 'loading',
      body: { appendChild() {} },
      getElementById: () => null,
      querySelectorAll: sel => (sel === 'a[href="/"]' ? [homeLink] : []),
      addEventListener: docTarget.addEventListener.bind(docTarget)
    },
    navigator: {
      serviceWorker: {
        controller: null,
        register: async url => { registeredUrl = url; return {}; },
        addEventListener() {}
      }
    },
    window: null
  };
  sandbox.window = {
    location: { href: 'https://tv.example/libretv/about.html' },
    SourceUtils: {
      getAppBasePath: () => '/libretv/',
      resolveAppPath: rel => `/libretv/${rel}`
    },
    addEventListener: winTarget.addEventListener.bind(winTarget)
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);

  docTarget.dispatchEvent({ type: 'DOMContentLoaded' });
  winTarget.dispatchEvent({ type: 'load' });
  assert.deepEqual(rewritten, [['href', '/libretv/']]);
  assert.equal(registeredUrl, '/libretv/service-worker.js');

  // Standalone fallback (watch.html does not load js/config.js) on /watch/ and /libretv/watch/
  for (const [href, expectedSw, expectedLinks] of [
    ['https://tv.example/watch/', '/service-worker.js', []],
    ['https://tv.example/libretv/watch/', '/libretv/service-worker.js', [['href', '/libretv/']]],
    ['https://tv.example/libretv/watch', '/libretv/service-worker.js', [['href', '/libretv/']]]
  ]) {
    const dt = createEventTarget();
    const wt = createEventTarget();
    const linkUpdates = [];
    const link = { setAttribute: (k, v) => linkUpdates.push([k, v]) };
    let sw = '';
    const sb = {
      URL,
      console,
      document: {
        readyState: 'loading',
        body: { appendChild() {} },
        getElementById: () => null,
        querySelectorAll: sel => (sel === 'a[href="/"]' ? [link] : []),
        addEventListener: dt.addEventListener.bind(dt)
      },
      navigator: {
        serviceWorker: {
          controller: null,
          register: async url => { sw = url; return {}; },
          addEventListener() {}
        }
      },
      window: {
        location: { href },
        addEventListener: wt.addEventListener.bind(wt)
      }
    };
    vm.createContext(sb);
    vm.runInContext(src, sb);
    dt.dispatchEvent({ type: 'DOMContentLoaded' });
    wt.dispatchEvent({ type: 'load' });
    assert.equal(sw, expectedSw, `SW mismatch for ${href}`);
    assert.deepEqual(linkUpdates, expectedLinks, `link rewrite mismatch for ${href}`);
  }
});

test('v1.10.15 android-app.js resolveSiteBasePath preserves /libretv without trailing slash', async () => {
  const src = await read('js/android-app.js');
  for (const [href, expectedBase, expectedManifest] of [
    ['https://tv.example/libretv', '/libretv/', '/libretv/download/android-update.json'],
    ['https://tv.example/libretv/', '/libretv/', '/libretv/download/android-update.json'],
    ['https://tv.example/libretv/index.html', '/libretv/', '/libretv/download/android-update.json'],
    ['https://tv.example/libretv/s=demo', '/libretv/', '/libretv/download/android-update.json'],
    ['https://tv.example/', '/', '/download/android-update.json'],
    ['https://tv.example/index.html', '/', '/download/android-update.json']
  ]) {
    const sandbox = {
      URL,
      console,
      navigator: { userAgent: 'Mozilla/5.0 (iPhone)', platform: 'iPhone', maxTouchPoints: 5 },
      document: {
        readyState: 'loading',
        baseURI: href,
        addEventListener() {},
        getElementById: () => null
      },
      window: {
        location: { href },
        addEventListener() {}
      }
    };
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox);
    assert.equal(sandbox.window.AndroidAppHint.resolveSiteBasePath(), expectedBase, `base mismatch for ${href}`);
    assert.equal(sandbox.window.AndroidAppHint.resolveManifestUrl(), expectedManifest, `manifest mismatch for ${href}`);
  }
});

test('v1.10.15 password.js exports isUiAuthBlocked, uses subpath auth URLs, and handles /libretv/s= queries', async () => {
  const src = await read('js/password.js');
  const fetchUrls = [];
  const docTarget = createEventTarget();
  const sandbox = {
    URL,
    URLSearchParams,
    Date,
    console: { log() {}, warn() {}, error() {} },
    localStorage: createMemoryStorage(),
    sessionStorage: createMemoryStorage(),
    CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    setTimeout: () => 1,
    clearTimeout() {},
    document: {
      addEventListener: docTarget.addEventListener.bind(docTarget),
      removeEventListener: docTarget.removeEventListener.bind(docTarget),
      dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
      getElementById: () => null
    },
    fetch: async url => {
      fetchUrls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ configured: true, authenticated: true }) };
    },
    window: null
  };
  sandbox.window = {
    __ENV__: { PASSWORD_PROTECTED: true },
    location: { pathname: '/libretv/s=matrix', search: '' },
    SourceUtils: {
      getAppBasePath: () => '/libretv/',
      resolveAppPath: rel => `/libretv/${rel}`
    },
    addEventListener() {}
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);

  assert.equal(typeof sandbox.window.isUiAuthBlocked, 'function');
  assert.equal(sandbox.window.isUiAuthBlocked(), true);
  assert.equal(sandbox.window.hasActiveSearchQuery(), true);

  await sandbox.window.checkSession();
  await sandbox.window.verifyPassword('pw', { emitEvent: false });
  await sandbox.window.logoutPassword({ showModal: false });
  assert.deepEqual(fetchUrls, [
    '/libretv/api/auth/status',
    '/libretv/api/auth/login',
    '/libretv/api/auth/logout'
  ]);
});

test('v1.10.15 config-manager sanitizeHistoryUrl & ui.js playFromHistory support subpath deployments', async () => {
  const [cmSrc, uiSrc] = await Promise.all([read('js/config-manager.js'), read('js/ui.js')]);
  const cmSandbox = {
    URL,
    console,
    sha256: async s => String(s.length),
    window: {
      location: { origin: 'https://tv.example' },
      SourceUtils: { getAppBasePath: () => '/libretv/' },
      DEFAULT_API_MIGRATION_VERSION: '1'
    }
  };
  vm.createContext(cmSandbox);
  vm.runInContext(cmSrc, cmSandbox);
  const { sanitizeHistoryUrl } = cmSandbox.window;

  assert.equal(sanitizeHistoryUrl('/libretv/player.html?id=1'), '/libretv/player.html?id=1');
  assert.equal(sanitizeHistoryUrl('https://tv.example/libretv/watch.html?id=2'), 'https://tv.example/libretv/watch.html?id=2');
  assert.equal(sanitizeHistoryUrl('/other/player.html?id=3'), '');
  assert.equal(sanitizeHistoryUrl('javascript:alert(1)'), '');

  let assigned = '';
  const fetched = [];
  const histUrl = '/libretv/player.html?url=https%3A%2F%2Fcdn.example%2Fep1.m3u8';
  const storage = createMemoryStorage({
    viewingHistory: JSON.stringify([{
      title: 'Sub Demo',
      url: histUrl,
      sourceName: 's1',
      sourceCode: 's1',
      vod_id: '9',
      episodeIndex: 0,
      episodes: ['https://cdn.example/ep1.m3u8']
    }])
  });
  const uiSandbox = {
    URL,
    URLSearchParams,
    AbortController,
    Date,
    console: { log() {}, warn() {}, error() {} },
    localStorage: storage,
    setTimeout: () => 1,
    clearTimeout() {},
    fetch: async url => {
      fetched.push(String(url));
      return { ok: true, status: 200, json: async () => ({ episodes: ['https://cdn.example/ep1.m3u8'] }) };
    },
    location: { origin: 'https://tv.example', pathname: '/libretv/', search: '', assign: u => { assigned = u; } },
    document: {
      body: { appendChild() {}, removeChild() {} },
      addEventListener() {},
      getElementById: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ id: '', className: '', textContent: '', style: {}, classList: createClassList(), setAttribute() {}, remove() {}, appendChild() {} })
    },
    window: null
  };
  uiSandbox.window = {
    location: uiSandbox.location,
    isUiAuthBlocked: () => false,
    sanitizeHistoryUrl,
    getDetailApiParamsForSource: () => '&source=s1',
    SourceUtils: {
      getAppBasePath: () => '/libretv/',
      resolveAppPath: rel => (rel ? `/libretv/${rel}` : '/libretv/'),
      isElementVisible: () => false
    },
    addEventListener() {},
    showToast() {}
  };
  vm.createContext(uiSandbox);
  vm.runInContext(uiSrc, uiSandbox);

  await uiSandbox.playFromHistory(histUrl, 'Sub Demo', 0, 12);
  assert.ok(fetched[0]?.startsWith('/libretv/api/detail?'), `expected subpath detail URL, got ${fetched[0]}`);
  assert.ok(assigned.startsWith('https://tv.example/libretv/player.html?'), `expected subpath player destination, got ${assigned}`);
});

test('v1.10.15 keyboard shortcuts (/ and Cmd/Ctrl+K), #configUrl/#addCustomApiForm Enter submit, and loadMovieSourceDetail via fetchVodDetail', async () => {
  const [appSrc, indexHtml] = await Promise.all([read('js/app.js'), read('index.html')]);
  assert.match(indexHtml, /id="customApiFormActions"/);

  const docTarget = createEventTarget();
  let focusedSearch = 0;
  let selectedSearch = 0;
  let modalVisible = false;
  let authBlocked = false;
  const searchInput = {
    tagName: 'INPUT',
    value: '',
    listeners: new Map(),
    addEventListener(type, fn) { this.listeners.set(type, fn); },
    focus() { focusedSearch += 1; },
    select() { selectedSearch += 1; }
  };
  const modalEl = {
    id: 'modal',
    hidden: false,
    style: { display: '' },
    classList: createClassList(['hidden'])
  };

  let scrollCalls = 0;
  let customNameFocused = 0;
  let customApiSaved = 0;
  const customInputs = new Map();
  for (const id of ['customApiName', 'customApiUrl', 'customApiDetail']) {
    const target = createEventTarget();
    customInputs.set(id, {
      id,
      value: id === 'customApiName' ? 'MySrc' : (id === 'customApiUrl' ? 'https://src.example' : ''),
      dataset: {},
      addEventListener: target.addEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
      focus() { if (id === 'customApiName') customNameFocused += 1; }
    });
  }
  const actionsDiv = { innerHTML: '' };
  const addForm = {
    id: 'addCustomApiForm',
    classList: createClassList(['hidden']),
    querySelector: sel => (sel === '#customApiFormActions' ? actionsDiv : null),
    scrollIntoView: () => { scrollCalls += 1; }
  };

  const modalChildren = new Map();
  let configFocused = 0;
  let confirmClicks = 0;
  const configTarget = createEventTarget();
  const configUrlEl = {
    id: 'configUrl',
    value: '',
    addEventListener: configTarget.addEventListener.bind(configTarget),
    dispatchEvent: configTarget.dispatchEvent.bind(configTarget),
    focus() { configFocused += 1; }
  };
  const confirmUrlBtn = {
    id: 'confirmUrlImport',
    disabled: false,
    textContent: '导入',
    addEventListener(type, fn) { if (type === 'click') this._onClick = fn; },
    click() { confirmClicks += 1; this._onClick?.(); }
  };
  modalChildren.set('configUrl', configUrlEl);
  modalChildren.set('confirmUrlImport', confirmUrlBtn);
  modalChildren.set('closeUrlModal', { addEventListener() {} });
  modalChildren.set('cancelUrlImport', { addEventListener() {} });
  modalChildren.set('urlImportStatus', { textContent: '', classList: createClassList(['hidden']) });

  const body = {
    children: [],
    appendChild(el) { this.children.push(el); el.parentNode = this; el.isConnected = true; },
    removeChild(el) { this.children = this.children.filter(c => c !== el); el.parentNode = null; }
  };

  let vodDetailCalls = 0;
  const settingsPanelEl = {
    id: 'settingsPanel',
    hidden: false,
    style: { display: '' },
    classList: createClassList()
  };
  const historyPanelEl = {
    id: 'historyPanel',
    hidden: false,
    style: { display: '' },
    classList: createClassList()
  };
  const byId = new Map([
    ['searchInput', searchInput],
    ['modal', modalEl],
    ['settingsPanel', settingsPanelEl],
    ['historyPanel', historyPanelEl],
    ['addCustomApiForm', addForm],
    ['customApiIsAdult', { checked: false }],
    ['customApisList', { innerHTML: '' }],
    ['selectedApiCount', { textContent: '' }],
    ...customInputs.entries(),
    ...modalChildren.entries()
  ]);

  const sandbox = {
    URL,
    URLSearchParams,
    AbortController,
    Date,
    console: { log() {}, warn() {}, error() {} },
    localStorage: createMemoryStorage({ selectedAPIs: '[]', customAPIs: '[]' }),
    DEFAULT_SELECTED_APIS: [],
    API_SITES: {},
    setTimeout: () => 1,
    clearTimeout() {},
    document: {
      body,
      addEventListener: docTarget.addEventListener.bind(docTarget),
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: id => byId.get(id) || null,
      createElement: () => ({ id: '', className: '', innerHTML: '', addEventListener() {} })
    },
    showToast() {},
    window: null
  };
  sandbox.window = {
    location: { origin: 'https://tv.example', pathname: '/libretv/', search: '' },
    history: { state: null, pushState() {} },
    isUiAuthBlocked: () => authBlocked,
    SourceUtils: {
      getAppBasePath: () => '/libretv/',
      resolveAppPath: rel => (rel ? `/libretv/${rel}` : '/libretv/'),
      isElementVisible: el => el === modalEl ? modalVisible : false
    },
    fetchVodDetail: async (source, id, opts) => {
      vodDetailCalls += 1;
      assert.equal(source, 'src_a');
      assert.equal(id, '42');
      assert.equal(opts.cacheBust, true);
      if (vodDetailCalls === 1) throw new Error('boom');
      return { code: 200, episodes: ['https://cdn.example/1.m3u8'] };
    },
    addEventListener() {}
  };
  vm.createContext(sandbox);
  vm.runInContext(appSrc, sandbox);

  sandbox.setupEventListeners();

  // '/' focuses searchInput
  let prevented = false;
  docTarget.dispatchEvent({ type: 'keydown', key: '/', target: { tagName: 'DIV' }, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(focusedSearch, 1);
  assert.equal(selectedSearch, 1);

  // 'Ctrl+K' focuses searchInput
  docTarget.dispatchEvent({ type: 'keydown', key: 'k', ctrlKey: true, target: { tagName: 'BODY' }, preventDefault() {} });
  assert.equal(focusedSearch, 2);

  // Ignored inside INPUT, contentEditable, authBlocked, open modal, or open settings/history drawer
  docTarget.dispatchEvent({ type: 'keydown', key: '/', target: { tagName: 'INPUT' }, preventDefault() {} });
  docTarget.dispatchEvent({ type: 'keydown', key: 'k', metaKey: true, target: { tagName: 'DIV', isContentEditable: true }, preventDefault() {} });
  authBlocked = true;
  docTarget.dispatchEvent({ type: 'keydown', key: '/', target: { tagName: 'DIV' }, preventDefault() {} });
  authBlocked = false;
  modalVisible = true;
  docTarget.dispatchEvent({ type: 'keydown', key: '/', target: { tagName: 'DIV' }, preventDefault() {} });
  modalVisible = false;
  settingsPanelEl.classList.add('show');
  docTarget.dispatchEvent({ type: 'keydown', key: '/', target: { tagName: 'DIV' }, preventDefault() {} });
  docTarget.dispatchEvent({ type: 'keydown', key: 'k', ctrlKey: true, target: { tagName: 'DIV' }, preventDefault() {} });
  settingsPanelEl.classList.remove('show');
  historyPanelEl.classList.add('show');
  docTarget.dispatchEvent({ type: 'keydown', key: '/', target: { tagName: 'DIV' }, preventDefault() {} });
  historyPanelEl.classList.remove('show');
  assert.equal(focusedSearch, 2);
  // Resumes once drawers are closed
  docTarget.dispatchEvent({ type: 'keydown', key: '/', target: { tagName: 'DIV' }, preventDefault() {} });
  assert.equal(focusedSearch, 3);

  // showAddCustomApiForm scrolls into view, focuses name, binds Enter submit
  sandbox.saveCustomApi = () => { customApiSaved += 1; };
  sandbox.showAddCustomApiForm();
  assert.equal(scrollCalls, 1);
  assert.equal(customNameFocused, 1);
  customInputs.get('customApiUrl').dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false, preventDefault() {} });
  assert.equal(customApiSaved, 1);

  // importConfigFromUrl auto-focuses #configUrl and submits on Enter
  await sandbox.importConfigFromUrl();
  assert.equal(configFocused, 1);
  configUrlEl.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true, preventDefault() {} });
  assert.equal(confirmClicks, 0);
  configUrlEl.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false, preventDefault() {} });
  assert.equal(confirmClicks, 1);

  // loadMovieSourceDetail delegates to window.fetchVodDetail and clears cache on error
  const session = { controller: new AbortController() };
  const entry = { sourceCode: 'src_a', vodId: '42', detailPromise: null };
  await assert.rejects(() => sandbox.loadMovieSourceDetail(session, entry), /boom/);
  assert.equal(entry.detailPromise, null);
  const detail = await sandbox.loadMovieSourceDetail(session, entry);
  assert.equal(vodDetailCalls, 2);
  assert.deepEqual(detail.episodes, ['https://cdn.example/1.m3u8']);
});

test('v1.10.15 douban-filter.js uses scrollIntoView for active chip with fallback', async () => {
  const src = await read('js/douban-filter.js');
  let scrolledOpts = null;
  const makeEl = tag => {
    const el = {
      tag,
      className: '',
      textContent: '',
      scrollWidth: 400,
      clientWidth: 120,
      scrollLeft: 0,
      offsetLeft: 200,
      children: [],
      setAttribute() {},
      addEventListener() {},
      append(...nodes) { this.children.push(...nodes); },
      appendChild(node) { this.children.push(node); },
      replaceChildren() { this.children = []; },
      querySelector(sel) {
        if (sel === '.is-active') return this.children.find(c => c.className === 'is-active') || null;
        return null;
      },
      scrollIntoView(opts) { scrolledOpts = opts; }
    };
    return el;
  };
  const sandbox = {
    URLSearchParams,
    document: { createElement: makeEl },
    window: { localStorage: createMemoryStorage() }
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  const container = makeEl('div');
  sandbox.window.DoubanFilter.renderPanel(container, 'movie', { genre: '科幻', region: '', year: '', sort: 'T' }, () => {}, new Date('2026-01-01'));
  assert.deepEqual({ ...scrolledOpts }, { inline: 'nearest', block: 'nearest', behavior: 'smooth' });
});

test('v1.10.15 api.js and source-health.js reuse SourceUtils.linkSignals and support subpath APIs', async () => {
  const [apiSrc, healthSrc] = await Promise.all([read('js/api.js'), read('js/source-health.js')]);
  let linkCalls = 0;
  const mockLinkSignals = () => {
    linkCalls += 1;
    const ctrl = new AbortController();
    return { signal: ctrl.signal, timedOut: () => false, cleanup() {}, dispose() {} };
  };
  const fetchedUrls = [];
  const apiSandbox = {
    URL,
    URLSearchParams,
    AbortController,
    Headers,
    Request,
    Response,
    Date,
    console: { log() {}, warn() {}, error() {} },
    PROXY_URL: '/libretv/proxy/',
    API_SITES: { s1: { name: 'S1', api: 'https://src.example/api.php/provide/vod/' } },
    API_CONFIG: {
      search: { path: '?ac=videolist&wd=', headers: {} },
      detail: { path: '?ac=videolist&ids=', headers: {} }
    },
    M3U8_PATTERN: /\$https?:\/\/[^"'\s]+?\.m3u8/g,
    fetch: async url => {
      fetchedUrls.push(String(url));
      return new Response(JSON.stringify({ code: 200, list: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    window: null
  };
  apiSandbox.window = {
    location: { origin: 'https://tv.example' },
    fetch: apiSandbox.fetch,
    getDetailApiParamsForSource: () => '&source=s1',
    DEFAULT_SELECTED_APIS: ['s1'],
    API_SITES: apiSandbox.API_SITES,
    SourceUtils: {
      getAppBasePath: () => '/libretv/',
      resolveAppPath: rel => `/libretv/${rel}`,
      linkSignals: mockLinkSignals,
      isSameOriginAuthUrl: () => true,
      isDirectPlayableUrl: () => true,
      buildVodApiUrl: (b, p) => `${b}${p}`
    }
  };
  vm.createContext(apiSandbox);
  vm.runInContext(apiSrc, apiSandbox);

  await apiSandbox.window.fetchVodDetail('s1', '99');
  assert.ok(fetchedUrls[0]?.startsWith('/libretv/api/detail?id=99&source=s1'));
  assert.ok(linkCalls >= 1, 'api.js fetchVodDetail should reuse SourceUtils.linkSignals');

  const healthSandbox = {
    URL,
    AbortController,
    Date,
    performance: { now: () => 0 },
    navigator: { onLine: true },
    localStorage: createMemoryStorage(),
    console: { log() {}, warn() {}, error() {} },
    document: { addEventListener() {}, getElementById: () => null },
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => 'application/vnd.apple.mpegurl' }, text: async () => '#EXTM3U\n' }),
    window: null
  };
  healthSandbox.window = {
    location: { origin: 'https://tv.example' },
    PROXY_URL: '/libretv/proxy/',
    API_SITES: apiSandbox.API_SITES,
    SourceUtils: {
      readJson: (_k, fb) => fb,
      writeJson() {},
      getSelectedSourceIds: () => ['s1'],
      setSelectedSourceIds() {},
      isPlayableMediaUrl: () => true,
      resolveAppPath: rel => `/libretv/${rel}`,
      linkSignals: mockLinkSignals
    }
  };
  vm.createContext(healthSandbox);
  vm.runInContext(healthSrc, healthSandbox);
  assert.match(healthSrc, /utils\(\)\?\.linkSignals/);
});

test('v1.10.15 diagnostics.html/js builds sanitized summary copy and offline.html handles online event', async () => {
  const [diagHtml, diagJs, offlineHtml] = await Promise.all([
    read('diagnostics.html'),
    read('js/diagnostics.js'),
    read('offline.html')
  ]);
  assert.match(diagHtml, /id="copyDiagnosticsSummaryBtn"/);
  assert.match(diagHtml, /href="\.\/"/);
  assert.match(offlineHtml, /addEventListener\('online'/);

  // Execute diagnostics.js with sensitive query/token to verify redaction
  let copiedText = '';
  let promptedText = '';
  const toastMsgs = [];
  const docTarget = createEventTarget();
  const byId = new Map([
    ['password-status', { className: '', innerHTML: '' }],
    ['proxy-status', { className: '', innerHTML: '' }],
    ['pwa-status', { className: '', innerHTML: '' }],
    ['source-status', { className: '', innerHTML: '' }],
    ['copyDiagnosticsSummaryBtn', { textContent: '复制脱敏诊断摘要', dataset: {} }]
  ]);
  const diagSandbox = {
    URL,
    URLSearchParams,
    AbortController,
    TextDecoder,
    console,
    setTimeout: () => 1,
    clearTimeout() {},
    escapeHtmlAttr: s => String(s ?? ''),
    navigator: {
      serviceWorker: { controller: {} },
      clipboard: { writeText: async txt => { copiedText = txt; } }
    },
    document: {
      addEventListener: docTarget.addEventListener.bind(docTarget),
      getElementById: id => byId.get(id) || null
    },
    fetch: async url => {
      const s = String(url);
      if (s.includes('manifest.json')) return { ok: true, status: 200 };
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ code: 1, list: [] })
      };
    },
    window: null
  };
  diagSandbox.window = {
    SITE_CONFIG: { version: '1.10.15' },
    location: { search: '?probeUrl=https%3A%2F%2Fsecret.example%2Fapi%3Ftoken%3DSECRET123' },
    SourceUtils: {
      resolveAppPath: rel => `/libretv/${rel}`,
      getSelectedSourceIds: () => ['s1'],
      buildVodApiUrl: (b, p) => `${b}?ac=${p.ac}&pg=${p.pg}`
    },
    checkSession: async () => ({ configured: true, authenticated: true }),
    loadSourceHealthReport: () => ({ summary: { ok: 4, failed: 1, total: 5, successRate: 80 } }),
    showToast: msg => toastMsgs.push(msg),
    prompt: (_msg, txt) => { promptedText = txt; }
  };
  vm.createContext(diagSandbox);
  vm.runInContext(diagJs, diagSandbox);
  await diagSandbox.window.renderDiagnostics({ force: true });
  const result = await diagSandbox.window.copyDiagnosticsSummary();
  assert.equal(result.ok, true);
  assert.match(copiedText, /1\.10\.15/);
  assert.match(copiedText, /已配置=是，已验证=是/);
  assert.match(copiedText, /4\/5 可用/);
  assert.doesNotMatch(copiedText, /SECRET123|secret\.example|token=/i);
  assert.ok(toastMsgs.length >= 1);

  // Fallback to prompt when clipboard fails
  diagSandbox.navigator.clipboard.writeText = async () => { throw new Error('denied'); };
  const fbResult = await diagSandbox.window.copyDiagnosticsSummary();
  assert.equal(fbResult.ok, false);
  assert.equal(fbResult.method, 'prompt');
  assert.match(promptedText, /1\.10\.15/);

  // Execute offline.html inline script under /libretv/offline.html
  const scriptMatch = offlineHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'offline.html must include inline script');
  const winTarget = createEventTarget();
  const offlineBanner = { hidden: true };
  let retryFocused = 0;
  const retryBtn = { textContent: '重试', focus() { retryFocused += 1; } };
  const offlineHrefUpdates = [];
  const homeLink = { setAttribute: (k, v) => offlineHrefUpdates.push([k, v]) };
  const offSandbox = {
    URL,
    window: {
      location: { href: 'https://tv.example/libretv/offline.html' },
      addEventListener: winTarget.addEventListener.bind(winTarget)
    },
    document: {
      querySelectorAll: sel => (sel === 'a[href="/"]' ? [homeLink] : []),
      getElementById: id => (id === 'onlineBanner' ? offlineBanner : (id === 'retryBtn' ? retryBtn : null))
    }
  };
  vm.createContext(offSandbox);
  vm.runInContext(scriptMatch[1], offSandbox);
  assert.deepEqual(offlineHrefUpdates, [['href', '/libretv/']]);
  winTarget.dispatchEvent({ type: 'online' });
  assert.equal(offlineBanner.hidden, false);
  assert.equal(retryBtn.textContent, '立即刷新');
  assert.equal(retryFocused, 1);
  winTarget.dispatchEvent({ type: 'offline' });
  assert.equal(offlineBanner.hidden, true);
  assert.equal(retryBtn.textContent, '重试');

  // Verify /watch/ and /libretv/watch/ strip watch route cleanly
  for (const [href, expectedUpdates] of [
    ['https://tv.example/watch/', []],
    ['https://tv.example/libretv/watch/', [['href', '/libretv/']]]
  ]) {
    const wt = createEventTarget();
    const updates = [];
    const hl = { setAttribute: (k, v) => updates.push([k, v]) };
    const sb = {
      URL,
      window: { location: { href }, addEventListener: wt.addEventListener.bind(wt) },
      document: {
        querySelectorAll: sel => (sel === 'a[href="/"]' ? [hl] : []),
        getElementById: () => null
      }
    };
    vm.createContext(sb);
    vm.runInContext(scriptMatch[1], sb);
    assert.deepEqual(updates, expectedUpdates, `offline link mismatch for ${href}`);
  }
});

test('v1.10.15 version-check.js fetches subpath VERSION.txt and removes unreachable branch', async () => {
  const src = await read('js/version-check.js');
  assert.doesNotMatch(src, /if \(!result\)/);
  assert.match(src, /resolveAppPath\('VERSION\.txt'\)/);
});
