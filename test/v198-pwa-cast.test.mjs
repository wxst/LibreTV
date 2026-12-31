import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const rootDir = path.resolve(import.meta.dirname, '..');
const read = file => readFile(path.join(rootDir, file), 'utf8');

function makeFakeTimers() {
  let nextId = 1;
  let now = 0;
  const timers = new Map();
  return {
    get now() { return now; },
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      timers.set(id, { fn, at: now + Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.at <= target && (!earliest || entry.at < earliest.entry.at)) {
            earliest = { id, entry };
          }
        }
        if (!earliest) break;
        now = earliest.entry.at;
        timers.delete(earliest.id);
        earliest.entry.fn();
      }
      now = target;
    },
    get pendingCount() { return timers.size; }
  };
}

function makeFakeElement(tag) {
  const listeners = new Map();
  const children = [];
  const attrs = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id: '',
    type: '',
    textContent: '',
    src: '',
    readyState: 0,
    duration: NaN,
    currentTime: 0,
    muted: false,
    parentNode: null,
    style: { cssText: '' },
    children,
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    appendChild(child) {
      child.parentNode = el;
      children.push(child);
      return child;
    },
    remove() {
      if (!el.parentNode) return;
      const idx = el.parentNode.children.indexOf(el);
      if (idx >= 0) el.parentNode.children.splice(idx, 1);
      el.parentNode = null;
    },
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, once: Boolean(opts?.once) });
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(type, list.filter(entry => entry.fn !== fn));
    },
    dispatch(type, event = {}) {
      const list = [...(listeners.get(type) || [])];
      for (const entry of list) {
        if (entry.once) el.removeEventListener(type, entry.fn);
        entry.fn(event);
      }
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    },
    load() {
      el.loadCalls = (el.loadCalls || 0) + 1;
    },
    play() {
      return Promise.resolve();
    },
    loadCalls: 0
  };
  return el;
}

test('V38 service-worker cacheFirst rejects redirected responses before caching', async () => {
  const swSource = await read('service-worker.js');
  const versionMatch = swSource.match(/^const APP_VERSION = '([^']+)';/m);
  assert.ok(versionMatch, 'APP_VERSION constant must remain intact');
  const cacheName = `libretv-shell-${versionMatch[1]}`;

  const listeners = new Map();
  const stores = new Map();
  const getStore = name => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  };

  let fetchHandler = async () => new Response('ok', { status: 200 });

  const sandbox = {
    URL,
    Set,
    Response,
    console,
    fetch: req => fetchHandler(req),
    caches: {
      async open(name) {
        const store = getStore(name);
        return {
          async match(key) {
            const k = typeof key === 'string' ? key : key.url;
            const hit = store.get(k);
            return hit ? hit.clone() : undefined;
          },
          async put(key, res) {
            const k = typeof key === 'string' ? key : key.url;
            store.set(k, res.clone());
          }
        };
      },
      async keys() { return [...stores.keys()]; },
      async delete(name) { return stores.delete(name); }
    },
    self: {
      location: { origin: 'https://tv.example' },
      addEventListener(type, fn) { listeners.set(type, fn); },
      skipWaiting() {},
      clients: { claim() {} }
    }
  };
  vm.runInNewContext(swSource, sandbox);

  const dispatchFetch = url => {
    let responsePromise;
    listeners.get('fetch')({
      request: { url, method: 'GET', mode: 'cors', destination: '' },
      respondWith: p => { responsePromise = p; }
    });
    return responsePromise;
  };

  const makeMockResponse = ({ body, status = 200, type = 'basic', redirected = false }) => {
    const res = new Response(body, { status });
    Object.defineProperty(res, 'type', { value: type });
    Object.defineProperty(res, 'redirected', { value: redirected });
    return res;
  };

  const shellStore = getStore(cacheName);
  const redirectedUrl = 'https://tv.example/libs/redirected.js';
  fetchHandler = async () => makeMockResponse({ body: 'redirect-body', redirected: true });
  const r1 = await dispatchFetch(redirectedUrl);
  assert.equal(await r1.text(), 'redirect-body');
  assert.equal(shellStore.has(redirectedUrl), false, 'redirected response must not pollute cacheFirst cache');

  const normalUrl = 'https://tv.example/libs/normal.js';
  fetchHandler = async () => makeMockResponse({ body: 'normal-body', redirected: false });
  const r2 = await dispatchFetch(normalUrl);
  assert.equal(await r2.text(), 'normal-body');
  assert.equal(shellStore.has(normalUrl), true, 'normal basic non-redirected response should be cached');

  const cachedBody = await (await shellStore.get(normalUrl).clone()).text();
  assert.equal(cachedBody, 'normal-body');
});

test('V39 cast-receiver cleans up non-HLS listeners across re-init and retries transient network errors boundedly', async () => {
  const [enhSrc, castSrc] = await Promise.all([read('js/player-enhancements.js'), read('js/cast-receiver.js')]);

  const timers = makeFakeTimers();
  const statusEl = { textContent: '' };
  const titleEl = { textContent: '' };
  const videoEl = makeFakeElement('video');
  const windowListeners = new Map();
  let fetchResponse = { status: 503 };
  let fetchCalls = 0;

  const loc = { origin: 'https://tv.example', search: `?url=${encodeURIComponent('https://cdn.example/movie.mp4')}&position=30` };
  const sandbox = {
    URL,
    URLSearchParams,
    console,
    Date: { now: () => timers.now },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetch: async () => {
      fetchCalls++;
      return fetchResponse;
    },
    location: loc,
    document: {
      title: '',
      addEventListener() {},
      getElementById: id => (id === 'castVideo' ? videoEl : id === 'castStatus' ? statusEl : id === 'castTitle' ? titleEl : null)
    },
    window: {
      location: loc,
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, []);
        windowListeners.get(type).push(fn);
      }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(enhSrc, sandbox);
  vm.runInContext(castSrc, sandbox);

  // Initial direct MP4 mount
  sandbox.window.initCastReceiver();
  assert.equal(videoEl.listenerCount('error'), 1);
  assert.equal(videoEl.listenerCount('loadedmetadata'), 1);
  assert.equal(videoEl.loadCalls, 1);

  // First transient error triggers bounded retry 1 (1000ms)
  videoEl.dispatch('error');
  assert.match(statusEl.textContent, /恢复/);
  timers.advance(1000);
  assert.equal(videoEl.loadCalls, 2);

  // Second transient error triggers bounded retry 2 (2000ms)
  videoEl.dispatch('error');
  assert.match(statusEl.textContent, /恢复/);
  timers.advance(2000);
  assert.equal(videoEl.loadCalls, 3);

  // Third error exceeds retry budget and gives up
  videoEl.dispatch('error');
  assert.match(statusEl.textContent, /失败/);
  assert.equal(timers.pendingCount, 0);

  // Re-initializing replaces listeners without leaking duplicates and ignores stale callbacks
  loc.search = `?url=${encodeURIComponent('/proxy/https%3A%2F%2Fcdn.example%2Fmovie2.mp4')}`;
  sandbox.window.initCastReceiver();
  assert.equal(videoEl.listenerCount('error'), 1, 'old non-HLS error listener must be removed on re-init');
  assert.equal(videoEl.listenerCount('loadedmetadata'), 1, 'old non-HLS loadedmetadata listener must be removed on re-init');

  // Proxy 404 gives up immediately without retry
  fetchResponse = { status: 404 };
  const loadsBefore404 = videoEl.loadCalls;
  videoEl.dispatch('error');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetchCalls, 1);
  assert.match(statusEl.textContent, /失败/);
  assert.equal(timers.pendingCount, 0);
  assert.equal(videoEl.loadCalls, loadsBefore404);

  // pagehide cleans up active non-HLS listeners and timers
  for (const fn of windowListeners.get('pagehide') || []) fn();
  assert.equal(videoEl.listenerCount('error'), 0);
  assert.equal(videoEl.listenerCount('loadedmetadata'), 0);
  assert.equal(timers.pendingCount, 0);
});

test('V39 cast-receiver stale proxy HEAD response from previous generation does not overwrite new source status', async () => {
  const [enhSrc, castSrc] = await Promise.all([read('js/player-enhancements.js'), read('js/cast-receiver.js')]);

  const timers = makeFakeTimers();
  const statusEl = { textContent: '' };
  const titleEl = { textContent: '' };
  const videoEl = makeFakeElement('video');
  let resolveOldFetch;

  const loc = { origin: 'https://tv.example', search: `?url=${encodeURIComponent('/proxy/https%3A%2F%2Fcdn.example%2Fold.mp4')}` };
  const sandbox = {
    URL,
    URLSearchParams,
    console,
    Date: { now: () => timers.now },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetch: () => new Promise(resolve => { resolveOldFetch = resolve; }),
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
  videoEl.dispatch('error');

  // Switch source before the old HEAD resolves
  loc.search = `?url=${encodeURIComponent('https://cdn.example/new.mp4')}`;
  sandbox.window.initCastReceiver();
  statusEl.textContent = '正在投屏播放';

  resolveOldFetch({ status: 401 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(statusEl.textContent, '正在投屏播放', 'stale 401 from previous generation must not overwrite current status');
});

test('V40 pwa-register shows a single dismissible bottom update banner on controllerchange without auto-reloading', async () => {
  const pwaSrc = await read('js/pwa-register.js');

  function runPwa({ hasController }) {
    const swListeners = new Map();
    const docListeners = new Map();
    const winListeners = new Map();
    const body = makeFakeElement('body');
    let reloadCalls = 0;

    const findById = (node, id) => {
      if (node.id === id) return node;
      for (const child of node.children || []) {
        const hit = findById(child, id);
        if (hit) return hit;
      }
      return null;
    };

    const loc = { reload() { reloadCalls++; } };
    const sandbox = {
      console: { info() {}, warn() {} },
      navigator: {
        serviceWorker: {
          controller: hasController ? {} : null,
          register: async () => ({}),
          addEventListener(type, fn) { swListeners.set(type, fn); }
        }
      },
      document: {
        body,
        createElement: tag => makeFakeElement(tag),
        getElementById: id => findById(body, id),
        addEventListener(type, fn) { docListeners.set(type, fn); }
      },
      window: {
        location: loc,
        addEventListener(type, fn) { winListeners.set(type, fn); }
      }
    };
    vm.runInNewContext(pwaSrc, sandbox);
    return {
      body,
      get reloadCalls() { return reloadCalls; },
      fireControllerChange() { swListeners.get('controllerchange')?.(); }
    };
  }

  // First install (hadController === false) must not show banner or reload
  const firstInstall = runPwa({ hasController: false });
  firstInstall.fireControllerChange();
  assert.equal(firstInstall.body.children.length, 0);
  assert.equal(firstInstall.reloadCalls, 0);

  // Subsequent update (hadController === true) shows singleton banner without auto-reloading
  const update = runPwa({ hasController: true });
  update.fireControllerChange();
  update.fireControllerChange();
  assert.equal(update.body.children.length, 1, 'update banner must be singleton');
  assert.equal(update.reloadCalls, 0, 'controllerchange must never auto-reload');

  const banner = update.body.children[0];
  assert.match(banner.textContent || banner.children.map(c => c.textContent).join(' '), /发现新版本，点击刷新/);

  const refreshBtn = banner.children.find(c => c.textContent === '立即刷新');
  const dismissBtn = banner.children.find(c => c.textContent === '稍后');
  assert.ok(refreshBtn, 'banner must include 立即刷新 button');
  assert.ok(dismissBtn, 'banner must include 稍后 button');

  dismissBtn.dispatch('click');
  assert.equal(update.body.children.length, 0, 'dismiss button must close banner');
  assert.equal(update.reloadCalls, 0);

  // Banner can reappear on a later controllerchange and clicking refresh reloads once
  update.fireControllerChange();
  assert.equal(update.body.children.length, 1);
  const newRefreshBtn = update.body.children[0].children.find(c => c.textContent === '立即刷新');
  newRefreshBtn.dispatch('click');
  assert.equal(update.reloadCalls, 1);
});
