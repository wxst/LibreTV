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

function createEventTarget() {
  const map = new Map();
  return {
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(map.get(event.type) || [])]) {
        fn(event);
      }
      return true;
    }
  };
}

test('v1.10.4 service-worker slimming keeps isVersionedAppAsset identical for all original paths', async () => {
  const sw = await read('service-worker.js');
  const assetBlockMatch = sw.match(/const VERSIONED_APP_ASSETS = new Set\(\[[\s\S]*?\]\);/);
  assert.ok(assetBlockMatch, 'expected VERSIONED_APP_ASSETS block');
  const assetBlock = assetBlockMatch[0];
  const removed = ['/diagnostics.html'];
  for (const entry of removed) {
    assert.equal(assetBlock.includes(`'${entry}'`), false, `expected ${entry} removed from VERSIONED_APP_ASSETS`);
  }

  const sandbox = {
    URL,
    caches: { open: async () => ({}) },
    self: { addEventListener() {}, clients: {}, skipWaiting() {} },
    fetch: async () => ({}),
    Response: { error: () => ({ ok: false }) }
  };
  vm.createContext(sandbox);
  vm.runInContext(sw, sandbox);

  const allOriginalPaths = [
    '/cast.html',
    '/watch.html',
    '/about.html',
    '/diagnostics.html',
    '/css/tailwind.css',
    '/css/theme.css',
    '/js/source-speed.js',
    '/js/source-availability.js',
    '/js/source-hosts.js',
    '/js/player-recommendations.js',
    '/js/mobile-fullscreen.js',
    '/js/config-manager.js',
    '/js/source-health.js',
    '/js/hls-ad-filter.js',
    '/js/player-enhancements.js',
    '/js/player-stats.js',
    '/js/player-download.js',
    '/js/video-enhance.js',
    '/js/danmaku.js',
    '/js/cast-receiver.js',
    '/js/diagnostics.js',
    '/js/app-cast.js',
    '/js/douban-filter.js'
  ];
  for (const p of allOriginalPaths) {
    const req = { url: `https://tv.example${p}` };
    const skipCache = sandbox.isDynamicEnvRequest(req) || sandbox.isVersionedAppAsset(req);
    assert.equal(skipCache, true, `expected skipCache(${p}) === true`);
  }
  for (const staticPath of ['/manifest.json', '/image/logo.png', '/offline.html']) {
    const req = { url: `https://tv.example${staticPath}` };
    const skipCache = sandbox.isDynamicEnvRequest(req) || sandbox.isVersionedAppAsset(req);
    assert.equal(skipCache, false, `expected skipCache(${staticPath}) === false`);
  }
});

test('v1.10.4 manifest/cast theme color and about footer align with index.html', async () => {
  const [manifestRaw, castHtml, aboutHtml] = await Promise.all([
    read('manifest.json'),
    read('cast.html'),
    read('about.html')
  ]);
  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.theme_color, '#07070d');
  assert.equal(manifest.background_color, '#07070d');
  assert.match(castHtml, /<meta name="theme-color" content="#07070d">/);

  assert.match(aboutHtml, /<meta name="theme-color" content="#07070d">/);
  const footer = aboutHtml.slice(aboutHtml.indexOf('<footer'), aboutHtml.indexOf('</footer>'));
  assert.match(footer, /class="footer py-8"/);
  assert.match(footer, /class="lt-brand-mark"/);
  assert.match(footer, /class="lt-footer-links mt-3 flex justify-center md:justify-end space-x-5 text-sm"/);
  assert.match(footer, /class="lt-link-accent"/);
  assert.match(footer, /href="\/"/);
  assert.match(footer, /href="about\.html"/);
});

test('v1.10.4 modal-accessibility exports isElementVisible and manages settings/history drawers on Esc and focus', async () => {
  const source = await read('js/modal-accessibility.js');
  const docTarget = createEventTarget();
  const observers = [];

  function makeElement(id, { classes = [], focusableChildren = [], inert = false, attrs = {} } = {}) {
    const target = createEventTarget();
    const attrMap = new Map(Object.entries(attrs));
    const el = {
      id,
      nodeType: 1,
      isConnected: true,
      hidden: false,
      inert,
      tabIndex: 0,
      style: { display: '' },
      classList: createClassList(classes),
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
      getAttribute: name => (attrMap.has(name) ? attrMap.get(name) : null),
      setAttribute: (name, value) => attrMap.set(name, String(value)),
      removeAttribute: name => attrMap.delete(name),
      contains: child => child === el || focusableChildren.includes(child),
      querySelector: () => null,
      querySelectorAll: selector => (selector.includes('button') ? focusableChildren : []),
      getClientRects: () => [{ width: 10, height: 10 }],
      focus() {
        document.activeElement = el;
      }
    };
    return el;
  }

  const triggerBtn = makeElement('settingsBtn');
  const closeSettingsBtn = makeElement('closeSettingsBtn');
  const settingsPanel = makeElement('settingsPanel', {
    focusableChildren: [closeSettingsBtn],
    inert: true,
    attrs: { 'aria-hidden': 'true', 'aria-label': '设置面板' }
  });
  const historyCloseBtn = makeElement('closeHistoryBtn');
  const historyPanel = makeElement('historyPanel', {
    focusableChildren: [historyCloseBtn],
    inert: true,
    attrs: { 'aria-hidden': 'true', 'aria-label': '观看历史' }
  });
  const passwordModal = makeElement('passwordModal', { classes: ['hidden'] });
  const byId = { settingsPanel, historyPanel, passwordModal };

  const document = {
    activeElement: triggerBtn,
    body: { nodeType: 1 },
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
    getElementById: id => byId[id] || null
  };

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      observers.push(this);
    }
    observe(target) {
      this.target = target;
    }
    disconnect() {}
    trigger() {
      this.cb([]);
    }
  }

  let settingsClosed = 0;
  let historyClosed = 0;
  const window = {
    closeSettingsPanel() {
      settingsClosed += 1;
      settingsPanel.classList.remove('show');
      settingsPanel.setAttribute('aria-hidden', 'true');
      settingsPanel.inert = true;
      observers.filter(o => o.target === settingsPanel).forEach(o => o.trigger());
    },
    closeHistoryPanel() {
      historyClosed += 1;
      historyPanel.classList.remove('show');
      historyPanel.setAttribute('aria-hidden', 'true');
      historyPanel.inert = true;
      observers.filter(o => o.target === historyPanel).forEach(o => o.trigger());
    }
  };

  const sandbox = { document, window, MutationObserver: MockMutationObserver };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);

  assert.equal(typeof window.isElementVisible, 'function');
  assert.equal(window.isElementVisible(null), false);
  assert.equal(window.isElementVisible({ hidden: true, style: {}, classList: createClassList() }), false);
  assert.equal(window.isElementVisible({ hidden: false, style: { display: 'none' }, classList: createClassList() }), false);
  assert.equal(window.isElementVisible({ hidden: false, style: { display: 'flex' }, classList: createClassList(['hidden']) }), true);
  assert.equal(window.isElementVisible({ hidden: false, style: {}, classList: createClassList(['hidden']) }), false);
  assert.equal(window.isElementVisible({ hidden: false, style: {}, classList: createClassList() }), true);

  docTarget.dispatchEvent({ type: 'DOMContentLoaded' });

  // Drawers must NOT gain role="dialog" or aria-modal="true" (would break ui.js outside-click detection)
  assert.equal(settingsPanel.getAttribute('role'), null);
  assert.equal(settingsPanel.getAttribute('aria-modal'), null);
  assert.equal(historyPanel.getAttribute('role'), null);
  assert.equal(historyPanel.getAttribute('aria-modal'), null);

  // Open settingsPanel: clears stale inert, focuses first focusable child
  document.activeElement = triggerBtn;
  settingsPanel.classList.add('show');
  settingsPanel.setAttribute('aria-hidden', 'false');
  observers.filter(o => o.target === settingsPanel).forEach(o => o.trigger());
  assert.equal(settingsPanel.inert, false);
  assert.equal(document.activeElement, closeSettingsBtn);

  // Escape while a modal is open must NOT close the drawer underneath
  passwordModal.classList.remove('hidden');
  let prevented = false;
  settingsPanel.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() { prevented = true; } });
  assert.equal(settingsClosed, 0);
  assert.equal(prevented, false);

  // Escape when no modal is open closes settingsPanel and restores focus to triggerBtn
  passwordModal.classList.add('hidden');
  settingsPanel.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(settingsClosed, 1);
  assert.equal(document.activeElement, triggerBtn);

  // Open historyPanel, Escape on document level closes it and restores focus
  historyPanel.classList.add('show');
  historyPanel.setAttribute('aria-hidden', 'false');
  observers.filter(o => o.target === historyPanel).forEach(o => o.trigger());
  assert.equal(document.activeElement, historyCloseBtn);

  docTarget.dispatchEvent({ type: 'keydown', key: 'Escape', defaultPrevented: false, preventDefault() {} });
  assert.equal(historyClosed, 1);
  assert.equal(document.activeElement, triggerBtn);

  // Switching directly from historyPanel -> settingsPanel must not steal focus or pollute previousFocus
  historyPanel.classList.add('show');
  historyPanel.setAttribute('aria-hidden', 'false');
  observers.filter(o => o.target === historyPanel).forEach(o => o.trigger());
  assert.equal(document.activeElement, historyCloseBtn);

  settingsPanel.classList.add('show');
  settingsPanel.setAttribute('aria-hidden', 'false');
  observers.filter(o => o.target === settingsPanel).forEach(o => o.trigger());
  assert.equal(document.activeElement, closeSettingsBtn);

  // Closing historyPanel afterwards must NOT steal focus away from open settingsPanel
  historyPanel.classList.remove('show');
  historyPanel.setAttribute('aria-hidden', 'true');
  historyPanel.inert = true;
  observers.filter(o => o.target === historyPanel).forEach(o => o.trigger());
  assert.equal(document.activeElement, closeSettingsBtn);

  // Closing settingsPanel restores focus to original triggerBtn (inherited from historyPanel)
  settingsPanel.classList.remove('show');
  settingsPanel.setAttribute('aria-hidden', 'true');
  settingsPanel.inert = true;
  observers.filter(o => o.target === settingsPanel).forEach(o => o.trigger());
  assert.equal(document.activeElement, triggerBtn);
});

test('v1.10.4 ui.js and modal-accessibility.js load together in the same global context without SyntaxError', async () => {
  const [uiSource, a11ySource] = await Promise.all([
    read('js/ui.js'),
    read('js/modal-accessibility.js')
  ]);
  const docTarget = createEventTarget();
  const window = { addEventListener() {} };
  const sandbox = {
    window,
    document: {
      body: { nodeType: 1 },
      addEventListener: docTarget.addEventListener.bind(docTarget),
      removeEventListener: docTarget.removeEventListener.bind(docTarget),
      dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
      getElementById: () => null,
      querySelectorAll: () => []
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    console: { log() {}, warn() {}, error() {} }
  };
  vm.createContext(sandbox);
  assert.doesNotThrow(() => {
    vm.runInContext(uiSource, sandbox);
    vm.runInContext(a11ySource, sandbox);
  });
  assert.equal(typeof window.isElementVisible, 'function');
  assert.equal(window.isElementVisible({ hidden: false, style: {}, classList: createClassList() }), true);
});

test('v1.10.4 password.js exports window.whenAuthReady(fn) and fires once when auth allows', async () => {
  const source = await read('js/password.js');
  const docTarget = createEventTarget();
  const document = {
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
    getElementById: () => null
  };
  const window = {
    __ENV__: { PASSWORD_PROTECTED: true },
    addEventListener() {}
  };
  const sandbox = {
    document,
    window,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    fetch: async () => ({
      ok: true,
      json: async () => ({ configured: true, authenticated: false })
    }),
    console: { log() {}, warn() {}, error() {} }
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);

  assert.equal(typeof window.whenAuthReady, 'function');

  let calls = 0;
  let waitedState = null;
  window.whenAuthReady(state => { calls += 1; waitedState = state; });

  // Simulate initPasswordProtection resolving unauthenticated
  await window.initPasswordProtection();
  assert.equal(calls, 0);

  // authReady with allowed: false must not invoke callback
  docTarget.dispatchEvent({ type: 'authReady', detail: { allowed: false } });
  assert.equal(calls, 0);

  // authReady with allowed: true invokes once with waited: true; subsequent passwordVerified must not double-fire
  docTarget.dispatchEvent({ type: 'authReady', detail: { allowed: true } });
  docTarget.dispatchEvent({ type: 'passwordVerified' });
  assert.equal(calls, 1);
  assert.equal(waitedState?.waited, true);

  // Already-ready case invokes immediately after ready promise with waited: false
  sandbox.fetch = async () => ({
    ok: true,
    json: async () => ({ configured: true, authenticated: true })
  });
  await window.initPasswordProtection();
  let immediateCalls = 0;
  let immediateState = null;
  window.whenAuthReady(state => { immediateCalls += 1; immediateState = state; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(immediateCalls, 1);
  assert.equal(immediateState?.waited, false);
});

test('v1.10.4 index-page, onboarding, ios-install, and version-check reuse window.whenAuthReady / window.isElementVisible', async () => {
  const [indexPageJs, onboardingJs, iosInstallJs, versionCheckJs] = await Promise.all([
    read('js/index-page.js'),
    read('js/onboarding.js'),
    read('js/ios-install.js'),
    read('js/version-check.js')
  ]);

  assert.match(indexPageJs, /window\.whenAuthReady/);
  assert.match(indexPageJs, /window\.isElementVisible/);
  assert.match(onboardingJs, /window\.whenAuthReady/);
  assert.match(onboardingJs, /window\.isElementVisible/);
  assert.match(iosInstallJs, /window\.whenAuthReady/);
  assert.match(iosInstallJs, /window\.isElementVisible/);
  assert.match(versionCheckJs, /window\.whenAuthReady/);

  // Behavioral check: onboarding.js invokes window.whenAuthReady when present
  let onboardingAuthCalls = 0;
  const docTarget = createEventTarget();
  const onboardingSandbox = {
    console: { log() {}, warn() {}, error() {} },
    CustomEvent: class { constructor(type) { this.type = type; } },
    localStorage: {
      getItem: key => (key === 'firstRunGuideSeen' ? '20260511-maintenance' : 'true'),
      setItem() {}
    },
    document: {
      body: { appendChild() {} },
      createElement: () => ({ id: '', className: '', innerHTML: '', remove() {} }),
      addEventListener: docTarget.addEventListener.bind(docTarget),
      removeEventListener: docTarget.removeEventListener.bind(docTarget),
      dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
      getElementById: () => null
    },
    window: {
      setTimeout: fn => { fn(); return 1; },
      whenAuthReady(fn) {
        onboardingAuthCalls += 1;
        fn();
      }
    }
  };
  vm.createContext(onboardingSandbox);
  vm.runInContext(onboardingJs, onboardingSandbox);
  docTarget.dispatchEvent({ type: 'DOMContentLoaded' });
  assert.equal(onboardingAuthCalls, 1);
});

test('v1.10.4 HTML pages load all local js/ scripts in order with zero lexical redeclaration conflicts', async () => {
  const pages = ['index.html', 'player.html', 'diagnostics.html', 'watch.html', 'cast.html', 'about.html'];
  const makeClassList = () => ({ add() {}, remove() {}, toggle() {}, contains: () => false });
  const makeEl = () => ({
    style: {},
    classList: makeClassList(),
    setAttribute() {},
    getAttribute: () => null,
    appendChild() {},
    addEventListener() {},
    removeEventListener() {}
  });

  for (const page of pages) {
    const html = await read(page);
    const scripts = [...html.matchAll(/<script[^>]+src=["']([^"']+)["'][^>]*>/gi)]
      .map(match => match[1].split('?')[0])
      .filter(src => src.startsWith('js/'));
    assert.ok(scripts.length > 0, `expected local scripts in ${page}`);

    const storage = { getItem: () => null, setItem() {}, removeItem() {}, key: () => null, length: 0 };
    const ctx = {
      console: { log() {}, warn() {}, error() {} },
      navigator: { userAgent: '', serviceWorker: { register: async () => ({}), addEventListener() {} } },
      location: {
        href: `https://tv.example/${page}`,
        pathname: `/${page}`,
        search: '',
        hash: '',
        origin: 'https://tv.example',
        host: 'tv.example',
        hostname: 'tv.example',
        protocol: 'https:',
        replace() {},
        assign() {},
        reload() {}
      },
      document: {
        readyState: 'loading',
        cookie: '',
        head: makeEl(),
        body: makeEl(),
        documentElement: makeEl(),
        addEventListener() {},
        removeEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
        createElement: makeEl
      },
      localStorage: storage,
      sessionStorage: storage,
      history: { state: null, replaceState() {}, pushState() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      ResizeObserver: class { observe() {} disconnect() {} },
      IntersectionObserver: class { observe() {} disconnect() {} },
      Artplayer: Object.assign(function Artplayer() {}, { RECONNECT_TIME_MAX: 5 }),
      Hls: function Hls() {},
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      AbortController,
      AbortSignal,
      Headers,
      Request,
      Response,
      fetch: async () => new Response('{}'),
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
      customElements: { define() {}, get() {} },
      crypto: globalThis.crypto,
      performance: { now: () => 0 }
    };
    ctx.window = ctx;
    ctx.self = ctx;
    ctx.globalThis = ctx;
    vm.createContext(ctx);

    for (const scriptPath of scripts) {
      const code = await read(scriptPath);
      try {
        new vm.Script(code, { filename: scriptPath }).runInContext(ctx);
      } catch (error) {
        assert.fail(`${page} failed while loading ${scriptPath}: ${error.name}: ${error.message}`);
      }
    }
  }
});
