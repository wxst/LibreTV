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

function createElement(tag = 'div', id = '', init = {}) {
  const classes = new Set(init.classes || []);
  const attrs = new Map(Object.entries(init.attrs || {}));
  const el = {
    tagName: String(tag).toUpperCase(),
    id,
    hidden: Boolean(init.hidden),
    textContent: '',
    value: init.value || '',
    dataset: {},
    style: { ...(init.style || {}) },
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
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    remove() {
      if (el.parentNode) {
        const i = el.parentNode.children.indexOf(el);
        if (i >= 0) el.parentNode.children.splice(i, 1);
        el.parentNode = null;
      }
    },
    contains: target => target === el || el.children.some(c => c.contains?.(target)),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    focus() {}
  };
  return el;
}

test('V32 password.js exports isAuthReady and requireAuth with options', async () => {
  const passwordJs = await readProjectFile('js/password.js');
  const storage = createMemoryStorage();
  const passwordModal = createElement('div', 'passwordModal', { classes: ['hidden'] });
  const titleEl = createElement('h2');
  const descEl = createElement('p');
  const formEl = createElement('form');
  const errorEl = createElement('p', 'passwordError', { classes: ['hidden'] });
  passwordModal.querySelector = sel => ({ h2: titleEl, p: descEl, form: formEl }[sel] || null);
  const warnings = [];
  const toasts = [];

  const sandbox = {
    console: { log() {}, warn: (...args) => warnings.push(args.join(' ')), error() {} },
    Date,
    Math,
    JSON,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Uint8Array,
    TextEncoder,
    Promise,
    URLSearchParams,
    crypto: globalThis.crypto,
    CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    setTimeout: () => 1,
    clearTimeout() {},
    localStorage: storage,
    showToast: (msg, type) => toasts.push({ msg, type }),
    __ENV__: { PASSWORD_PROTECTED: false },
    document: {
      addEventListener() {},
      dispatchEvent() {},
      getElementById: id => ({ passwordModal, passwordError: errorEl }[id] || null),
      createElement: tag => createElement(tag)
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(passwordJs, sandbox);

  assert.equal(typeof sandbox.isAuthReady, 'function');
  assert.equal(typeof sandbox.requireAuth, 'function');

  // Password not configured -> not ready & requireAuth returns false
  assert.equal(sandbox.isAuthReady(), false);
  assert.equal(sandbox.requireAuth(), false);
  assert.equal(warnings.length, 1);
  assert.equal(passwordModal.style.display, 'flex');

  // silent suppresses warning, message triggers toast
  assert.equal(sandbox.requireAuth({ silent: true, message: '请先登录' }), false);
  assert.equal(warnings.length, 1);
  assert.deepEqual(toasts, [{ msg: '请先登录', type: 'warning' }]);

  // Configured but unverified -> still false
  sandbox.__ENV__.PASSWORD_PROTECTED = true;
  assert.equal(sandbox.isAuthReady(), false);
  assert.equal(sandbox.requireAuth({ silent: true }), false);

  // Verified -> true
  storage.setItem('passwordVerified', JSON.stringify({ verified: true, timestamp: Date.now() }));
  assert.equal(sandbox.isAuthReady(), true);
  assert.equal(sandbox.requireAuth(), true);
  assert.equal(warnings.length, 1);

  // Respects overridden window.ensurePasswordProtection
  let overrideCalls = 0;
  sandbox.window.ensurePasswordProtection = () => {
    overrideCalls += 1;
    throw new Error('custom deny');
  };
  assert.equal(sandbox.requireAuth({ silent: true }), false);
  assert.equal(overrideCalls, 1);
});

test('V32 ui.js exports isElementVisible and delegates toggleSettings to requireAuth', async () => {
  const uiJs = await readProjectFile('js/ui.js');
  const settingsPanel = createElement('div', 'settingsPanel', { classes: ['settings-panel'] });
  const authCalls = [];
  let allowAuth = false;

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    localStorage: createMemoryStorage(),
    document: {
      addEventListener() {},
      getElementById: id => (id === 'settingsPanel' ? settingsPanel : null),
      querySelector: () => null,
      querySelectorAll: () => []
    },
    window: {
      addEventListener() {},
      requireAuth: () => {
        authCalls.push('requireAuth');
        return allowAuth;
      }
    }
  };
  sandbox.window.document = sandbox.document;
  vm.createContext(sandbox);
  vm.runInContext(uiJs, sandbox);

  const isVisible = sandbox.window.isElementVisible;
  assert.equal(typeof isVisible, 'function');
  assert.equal(typeof sandbox.window.isPanelOutsideClickBlocked, 'function');
  assert.equal(isVisible(null), false);
  assert.equal(isVisible(createElement('div', 'a', { hidden: true })), false);
  assert.equal(isVisible(createElement('div', 'b', { style: { display: 'none' } })), false);
  assert.equal(isVisible(createElement('div', 'c', { classes: ['hidden'], style: { display: 'flex' } })), true);
  assert.equal(isVisible(createElement('div', 'd', { classes: ['hidden'] })), false);
  assert.equal(isVisible(createElement('div', 'e')), true);

  sandbox.toggleSettings({ stopPropagation() {} });
  assert.equal(authCalls.length, 1);
  assert.equal(settingsPanel.classList.contains('show'), false);

  allowAuth = true;
  sandbox.toggleSettings({ stopPropagation() {} });
  assert.equal(authCalls.length, 2);
  assert.equal(settingsPanel.classList.contains('show'), true);
});

test('V32 app.js uses requireAuth and removes duplicated outside-click & dead filter cleanup', async () => {
  const appJs = await readProjectFile('js/app.js');

  assert.equal(appJs.includes('filter-disabled'), false);
  assert.equal(appJs.includes('filter-tooltip'), false);
  // Single helper handles ensurePasswordProtection fallback once (not 3 copies)
  const ensureMatches = appJs.match(/ensurePasswordProtection/g) || [];
  assert.ok(ensureMatches.length <= 2, `expected <=2 ensurePasswordProtection refs in app.js, got ${ensureMatches.length}`);
  assert.equal(appJs.includes('const topIds = new Set('), false);

  const authCalls = [];
  const locationObj = { href: 'https://libretv.example/', origin: 'https://libretv.example' };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    Date,
    localStorage: createMemoryStorage(),
    DEFAULT_SELECTED_APIS: [],
    API_SITES: {},
    document: { addEventListener() {}, getElementById: () => null },
    window: {
      location: locationObj,
      requireAuth: () => {
        authCalls.push('requireAuth');
        return false;
      }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(appJs, sandbox);

  await sandbox.search();
  await sandbox.showDetails('1', '影片', 'src');
  sandbox.playVideo('https://cdn.example/a.m3u8', '影片', 'src', 0, '1');
  assert.equal(authCalls.length, 3);
  assert.equal(locationObj.href, 'https://libretv.example/');
});

test('V32 ios-install.js and onboarding.js reuse window.isElementVisible and window.isAuthReady', async () => {
  const [iosJs, onboardingJs] = await Promise.all([
    readProjectFile('js/ios-install.js'),
    readProjectFile('js/onboarding.js')
  ]);

  // onboarding.js delegates to window.isElementVisible and window.isAuthReady
  let visCalls = 0;
  let authCalls = 0;
  const disclaimer = createElement('div', 'disclaimerModal', { classes: ['hidden'] });
  const listeners = new Map();
  const onboardingSandbox = {
    console: { log() {}, warn() {}, error() {} },
    CustomEvent: class { constructor(type) { this.type = type; } },
    setTimeout: fn => { fn(); return 1; },
    localStorage: createMemoryStorage({ hasSeenDisclaimer: 'true' }),
    document: {
      body: createElement('body'),
      getElementById: id => (id === 'disclaimerModal' ? disclaimer : null),
      createElement: tag => createElement(tag),
      addEventListener: (t, fn) => listeners.set(t, fn),
      removeEventListener() {},
      dispatchEvent() {}
    },
    window: {
      setTimeout: fn => { fn(); return 1; },
      isElementVisible: el => {
        visCalls += 1;
        return Boolean(el && !el.classList.contains('hidden'));
      },
      isAuthReady: () => {
        authCalls += 1;
        return true;
      }
    }
  };
  vm.createContext(onboardingSandbox);
  vm.runInContext(onboardingJs, onboardingSandbox);
  listeners.get('DOMContentLoaded')?.();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(authCalls >= 1, 'onboarding.js should call window.isAuthReady');
  assert.ok(visCalls >= 1, 'onboarding.js should call window.isElementVisible');

  // ios-install.js delegates to window.isElementVisible and window.isAuthReady
  let iosVisCalls = 0;
  let iosAuthCalls = 0;
  const iosDisclaimer = createElement('div', 'disclaimerModal', { classes: ['hidden'] });
  const iosCard = createElement('div', 'iosInstallCard');
  const iosSteps = createElement('p');
  iosCard.querySelector = () => iosSteps;
  const iosBody = createElement('body');
  const iosSandbox = {
    console: { log() {}, warn() {}, error() {} },
    navigator: { userAgent: 'iPhone', platform: 'iPhone', maxTouchPoints: 5, standalone: false },
    localStorage: createMemoryStorage({ hasSeenDisclaimer: 'true', firstRunGuideSeen: 'true' }),
    setTimeout: fn => { fn(); return 1; },
    clearTimeout() {},
    document: {
      readyState: 'complete',
      body: iosBody,
      getElementById: id => ({
        disclaimerModal: iosDisclaimer,
        iosInstallCard: iosCard,
        searchInput: createElement('input', 'searchInput')
      }[id] || null),
      querySelector: () => null,
      createElement: tag => {
        const el = createElement(tag);
        el.querySelector = () => createElement('span');
        return el;
      },
      addEventListener() {},
      removeEventListener() {}
    },
    window: {
      matchMedia: () => ({ matches: false }),
      isElementVisible: el => {
        iosVisCalls += 1;
        return Boolean(el && !el.classList.contains('hidden'));
      },
      isAuthReady: () => {
        iosAuthCalls += 1;
        return true;
      }
    }
  };
  vm.createContext(iosSandbox);
  vm.runInContext(iosJs, iosSandbox);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(iosAuthCalls >= 1, 'ios-install.js should call window.isAuthReady');
  assert.ok(iosVisCalls >= 1, 'ios-install.js should call window.isElementVisible');
});

test('V32 CSS removes dead rules and consolidates .position-restore-hint and toggle styles', async () => {
  const [stylesCss, themeCss, playerCss, modalsCss, playerHtml] = await Promise.all([
    readProjectFile('css/styles.css'),
    readProjectFile('css/theme.css'),
    readProjectFile('css/player.css'),
    readProjectFile('css/modals.css'),
    readProjectFile('player.html')
  ]);

  // Dead rules removed from styles.css while keeping keyframes used by modals.css
  assert.equal(/#modal\.(?:show|hide)\b/.test(stylesCss), false);
  assert.equal(/\.filter-disabled\b/.test(stylesCss), false);
  assert.equal(/\.filter-tooltip\b/.test(stylesCss), false);
  assert.match(modalsCss, /animation:\s*fadeIn\b/);
  assert.match(modalsCss, /animation:\s*fadeOut\b/);
  assert.match(stylesCss, /@keyframes fadeIn\b/);
  assert.match(stylesCss, /@keyframes fadeOut\b/);

  // .position-restore-hint lives solely in css/player.css (loaded by player.html)
  assert.equal(/\.position-restore-hint\b/.test(stylesCss), false);
  assert.match(playerCss, /\.position-restore-hint\s*\{[\s\S]*?pointer-events:\s*none;/);
  assert.match(playerCss, /\.position-restore-hint\.show\s*\{/);
  assert.match(playerHtml, /href="css\/player\.css"/);

  // Toggle rules live solely in css/theme.css (loaded after styles.css on every HTML page)
  assert.equal(/\.toggle-bg\b|\.toggle-dot\b/.test(stylesCss), false);
  assert.match(themeCss, /html body \.toggle-bg\s*\{[\s\S]*?transition:\s*background-color/);
  assert.match(themeCss, /html body \.toggle-dot\s*\{[\s\S]*?transition:\s*transform/);
  for (const id of ['yellowFilterToggle', 'adFilterToggle', 'doubanToggle']) {
    assert.match(themeCss, new RegExp(`#${id}:checked\\s*\\+\\s*\\.toggle-bg`));
    assert.match(themeCss, new RegExp(`#${id}:checked\\s*~\\s*\\.toggle-dot`));
    assert.match(themeCss, new RegExp(`#${id}:hover\\s*\\+\\s*\\.toggle-bg`));
    assert.match(themeCss, new RegExp(`#${id}:focus\\s*\\+\\s*\\.toggle-bg`));
    assert.match(themeCss, new RegExp(`#${id}:focus-visible\\s*\\+\\s*\\.toggle-bg`));
    assert.match(themeCss, new RegExp(`html\\.tv-mode #${id}:focus-visible\\s*\\+\\s*\\.toggle-bg`));
  }
  assert.match(themeCss, /html\.tv-mode\s+\.douban-card:focus/);
  assert.match(themeCss, /html\.tv-mode\s+\[data-douban-card\]:focus/);

  for (const page of ['index.html', 'player.html', 'about.html', 'diagnostics.html']) {
    const html = await readProjectFile(page);
    const stylesPos = html.indexOf('css/styles.css');
    const themePos = html.indexOf('css/theme.css');
    assert.ok(stylesPos >= 0 && themePos > stylesPos, `${page} must load css/theme.css after css/styles.css`);
  }
  const offlineHtml = await readProjectFile('offline.html');
  assert.doesNotMatch(offlineHtml, /css\/(?:styles|theme|tailwind)\.css/);
  assert.doesNotMatch(offlineHtml, /js\//);
  assert.match(offlineHtml, /<style>[\s\S]*#07070d[\s\S]*<\/style>/);
});
