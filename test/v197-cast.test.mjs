import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

function makeFakeElement(tag = 'div') {
  const classes = new Set();
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    hidden: false,
    disabled: false,
    innerHTML: '',
    dataset: {},
    children: [],
    parentNode: null,
    nextSibling: null,
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      contains: name => classes.has(name)
    },
    get className() { return [...classes].join(' '); },
    set className(value) {
      classes.clear();
      String(value || '').split(/\s+/).filter(Boolean).forEach(n => classes.add(n));
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event) {
      for (const fn of listeners.get(type) || []) fn(event);
    },
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      child.parentNode = el;
      const idx = el.children.indexOf(ref);
      if (idx >= 0) el.children.splice(idx, 0, child);
      else el.children.push(child);
      return child;
    },
    remove() {
      if (!el.parentNode) return;
      el.parentNode.children = el.parentNode.children.filter(c => c !== el);
      el.parentNode = null;
    },
    querySelector(sel) {
      if (!el._sub) el._sub = new Map();
      if (!el._sub.has(sel)) el._sub.set(sel, makeFakeElement('div'));
      return el._sub.get(sel);
    }
  };
  return el;
}

function makeFakeTimers() {
  let nextId = 1;
  let now = 0;
  const tasks = new Map();
  return {
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      tasks.set(id, { fn, at: now + delay });
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
    advance(ms) {
      now += ms;
      for (const [id, task] of [...tasks.entries()]) {
        if (task.at <= now) {
          tasks.delete(id);
          task.fn();
        }
      }
    }
  };
}

function loadCast(castSrc, { version, controlFn } = {}) {
  const timers = makeFakeTimers();
  const toasts = [];
  const calls = [];
  const anchor = makeFakeElement('div');
  const body = makeFakeElement('body');
  body.appendChild(anchor);
  const libreTVApp = {
    discover() {},
    control: controlFn || function (...args) {
      calls.push(args);
    }
  };
  if (typeof version === 'string') {
    libreTVApp.version = () => version;
  }
  const sandbox = {
    console,
    URL,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    document: {
      body,
      getElementById: id => (id === 'playerContainer' ? anchor : null),
      createElement: tag => makeFakeElement(tag)
    },
    window: {
      location: { origin: 'https://tv.example', href: 'https://tv.example/player.html' },
      isPasswordProtected: () => false,
      showToast: (msg, type) => toasts.push({ msg, type }),
      LibreTVApp: libreTVApp
    }
  };
  sandbox.window.window = sandbox.window;
  vm.createContext(sandbox);
  vm.runInContext(castSrc, sandbox);
  return { cast: sandbox.window.LibreTVCast, timers, toasts, calls, body };
}

function pickDevice(env, index) {
  const panel = env.body.children.find(el => el.classList.contains('cast-panel-backdrop'));
  const btn = { dataset: { index: String(index) } };
  panel.dispatch('click', { target: { closest: sel => (sel === '.cast-device' ? btn : null) } });
}

test('v1.9.7 V33 app-cast passes seq & deviceId and drops stale TV A stop callback after switching to TV B', async () => {
  const castSrc = await read('js/app-cast.js');
  const env = loadCast(castSrc, { version: '1.2.3' });
  const devices = [
    { id: 'tvA', name: '客厅电视' },
    { id: 'tvB', name: '卧室电视' }
  ];

  // Start playing on TV A (seq 1)
  env.cast.open({ url: 'https://cdn.example/ep1.m3u8', title: '第1集' });
  env.cast.onDevices({ devices });
  pickDevice(env, 0);
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].length, 6, 'new APK receives 6 args including seq');
  const [dev1, act1, , , , seq1] = env.calls[0];
  assert.equal(dev1, 'tvA');
  assert.equal(act1, 'play');
  assert.equal(seq1, 1);
  env.cast.onResult({ action: 'play', deviceId: 'tvA', seq: seq1, ok: true });

  // Stop TV A (seq 2) -> times out locally after 5s
  env.cast.stop();
  const seq2 = env.calls[1][5];
  assert.equal(env.calls[1][0], 'tvA');
  assert.equal(env.calls[1][1], 'stop');
  assert.equal(seq2, 2);
  env.timers.advance(5000);
  assert.equal(env.cast.active, false);

  // Immediately switch to TV B (seq 3)
  env.cast.open({ url: 'https://cdn.example/ep1.m3u8', title: '第1集' });
  env.cast.onDevices({ devices });
  pickDevice(env, 1);
  const seq3 = env.calls[2][5];
  assert.equal(env.calls[2][0], 'tvB');
  assert.equal(seq3, 3);
  assert.equal(env.cast.active, true);

  // Stale stop callback from TV A arrives while TV B is connecting -> ignored
  env.cast.onResult({ action: 'stop', deviceId: 'tvA', seq: seq2, ok: true });
  assert.equal(env.cast.active, true, 'late stop from TV A must not disconnect TV B while connecting');

  // TV B play completes
  env.cast.onResult({ action: 'play', deviceId: 'tvB', seq: seq3, ok: true });
  assert.equal(env.cast.active, true);

  // Stale stop callback from TV A arrives after TV B is playing -> ignored
  env.cast.onResult({ action: 'stop', deviceId: 'tvA', seq: seq2, ok: false, error: 'timeout' });
  assert.equal(env.cast.active, true, 'late stop from TV A must not disconnect active TV B');

  // Reconnect to same TV A (stops active TV B with seq 4, plays TV A with seq 5) and receive stale seq 2 stop -> ignored
  env.cast.open({ url: 'https://cdn.example/ep1.m3u8', title: '第1集' });
  env.cast.onDevices({ devices });
  pickDevice(env, 0);
  assert.equal(env.calls[3][0], 'tvB');
  assert.equal(env.calls[3][1], 'stop');
  assert.equal(env.calls[3][5], 4);
  const seq5 = env.calls[4][5];
  assert.equal(env.calls[4][0], 'tvA');
  assert.equal(env.calls[4][1], 'play');
  assert.equal(seq5, 5);
  env.cast.onResult({ action: 'stop', deviceId: 'tvA', seq: seq2, ok: true });
  assert.equal(env.cast.active, true, 'stale seq stop for same device must be ignored');

  // Matching seq 5 play completes
  env.cast.onResult({ action: 'play', deviceId: 'tvA', seq: seq5, ok: true });
  assert.equal(env.cast.active, true);
  // Real stop (seq 6) disconnects cleanly
  env.cast.stop();
  const seq6 = env.calls[5][5];
  assert.equal(seq6, 6);
  env.cast.onResult({ action: 'stop', deviceId: 'tvA', seq: seq6, ok: true });
  assert.equal(env.cast.active, false);
});

test('v1.9.7 V33 app-cast remains backward compatible with legacy 5-arg APK and missing seq/deviceId', async () => {
  const castSrc = await read('js/app-cast.js');

  // 1) Version 1.2.2 skips 6th argument cleanly
  const oldVerCalls = [];
  const oldVerEnv = loadCast(castSrc, {
    version: '1.2.2',
    controlFn: (...args) => oldVerCalls.push(args)
  });
  oldVerEnv.cast.open({ url: 'https://cdn.example/ep1.m3u8', title: '第1集' });
  oldVerEnv.cast.onDevices({ devices: [{ id: 'tvA', name: '客厅电视' }, { id: 'tvB', name: '卧室电视' }] });
  pickDevice(oldVerEnv, 0);
  assert.equal(oldVerCalls[0].length, 5, 'legacy APK 1.2.2 must receive 5 args');
  oldVerEnv.cast.onResult({ action: 'play', ok: true });
  oldVerEnv.cast.stop();
  oldVerEnv.timers.advance(5000);
  assert.equal(oldVerEnv.cast.active, false);
  // Switch to TV B; stray legacy stop without seq/deviceId is dropped while inFlightAction is 'play'
  oldVerEnv.cast.open({ url: 'https://cdn.example/ep1.m3u8', title: '第1集' });
  oldVerEnv.cast.onDevices({ devices: [{ id: 'tvA', name: '客厅电视' }, { id: 'tvB', name: '卧室电视' }] });
  pickDevice(oldVerEnv, 1);
  oldVerEnv.cast.onResult({ action: 'stop', ok: false, error: 'timeout' });
  assert.equal(oldVerEnv.cast.active, true, 'stray legacy stop must not interrupt TV B play');

  // 2) Unknown version throwing signature mismatch falls back once to 5 args and stays on 5 args
  const fallbackCalls = [];
  const fallbackEnv = loadCast(castSrc, {
    controlFn: (...args) => {
      if (args.length > 5) throw new Error('Error invoking control: Java method not found');
      fallbackCalls.push(args);
    }
  });
  fallbackEnv.cast.open({ url: 'https://cdn.example/ep1.m3u8', title: '第1集' });
  fallbackEnv.cast.onDevices({ devices: [{ id: 'tv1', name: '客厅电视' }] });
  pickDevice(fallbackEnv, 0);
  assert.equal(fallbackCalls.length, 1);
  assert.equal(fallbackCalls[0].length, 5);
  fallbackEnv.cast.onResult({ action: 'play', ok: true });
  fallbackEnv.cast.stop();
  assert.equal(fallbackCalls.length, 2);
  assert.equal(fallbackCalls[1].length, 5);
  fallbackEnv.cast.onResult({ action: 'stop', ok: true });
  assert.equal(fallbackEnv.cast.active, false);

  // 3) Empty-string seq is not coerced to numeric 0, and WebView Gin Java Bridge parameter errors fall back
  const ginCalls = [];
  const ginEnv = loadCast(castSrc, {
    controlFn: (...args) => {
      if (args.length > 5) throw new Error('Error invoking control: incompatible parameter count');
      ginCalls.push(args);
    }
  });
  ginEnv.cast.open({ url: 'https://cdn.example/ep1.m3u8', title: '第1集' });
  ginEnv.cast.onDevices({ devices: [{ id: 'tv1', name: '客厅电视' }] });
  pickDevice(ginEnv, 0);
  assert.equal(ginCalls.length, 1);
  assert.equal(ginCalls[0].length, 5, 'Gin Java Bridge parameter error must fall back to 5 args');
  // Matching play with seq:'' must be treated as missing seq (not 0), so legacy path accepts matching inFlightAction
  ginEnv.cast.onResult({ action: 'play', seq: '', ok: true });
  ginEnv.cast.follow({ url: 'https://cdn.example/ep2.m3u8', title: '第2集' });
  assert.equal(ginCalls.length, 2, 'play with seq:\'\' must clear busy via legacy path so follow dispatches immediately');
  assert.equal(ginCalls[1][3], '第2集');
  // Stray stop with seq:'' while inFlightAction is 'play' must still be ignored
  ginEnv.cast.onResult({ action: 'stop', seq: '', ok: false });
  assert.equal(ginEnv.cast.active, true);
  // Real stop with seq:0 does not match inFlightSeq (2) and must be ignored
  ginEnv.cast.onResult({ action: 'stop', seq: 0, ok: false });
  assert.equal(ginEnv.cast.active, true);
});

test('v1.9.7 V33-V37 Android source contracts and version 1.2.3 bump', async () => {
  const [gradle, activity, dlna] = await Promise.all([
    read('android/app/build.gradle'),
    read('android/app/src/main/java/io/github/wxst/libretv/MainActivity.java'),
    read('android/app/src/main/java/io/github/wxst/libretv/DlnaClient.java')
  ]);

  const versionCode = Number(gradle.match(/versionCode\s+(\d+)/)?.[1] || 0);
  assert.ok(versionCode >= 8, `expected versionCode >= 8, got ${versionCode}`);
  const versionName = gradle.match(/versionName\s+'(\d+\.\d+\.\d+)'/)?.[1] || '';
  assert.match(versionName, /^\d+\.\d+\.\d+$/);
  const [maj, min, pat] = versionName.split('.').map(Number);
  assert.ok(maj > 1 || (maj === 1 && (min > 2 || (min === 2 && pat >= 3))), `expected versionName >= 1.2.3, got ${versionName}`);

  // V33: Bridge.control overload echoes deviceId and seq
  assert.match(activity, /public void control\(String deviceId, String action, String url, String title, double seconds, int seq\)/);
  assert.match(activity, /result\.put\("deviceId",\s*deviceId == null \? "" : deviceId\)/);
  assert.match(activity, /result\.put\("seq",\s*seq\.intValue\(\)\)/);
  assert.match(activity, /if\s*\(\s*latest != null && order < latest\s*\)/);
  assert.doesNotMatch(activity, /!"stop"\.equals\(safeAction\)\s*&&\s*latest != null/);

  // V34: separate discover/control/stop executors shutdown in onDestroy
  assert.match(activity, /discoverExecutor\s*=\s*Executors\.newSingleThreadExecutor/);
  assert.match(activity, /controlExecutor\s*=\s*Executors\.newSingleThreadExecutor/);
  assert.match(activity, /stopExecutor\s*=\s*Executors\.newSingleThreadExecutor/);
  assert.match(activity, /discoverExecutor\.shutdownNow\(\)/);
  assert.match(activity, /controlExecutor\.shutdownNow\(\)/);
  assert.match(activity, /stopExecutor\.shutdownNow\(\)/);
  assert.doesNotMatch(activity, /\bworker\b/);

  // V35: onReceivedHttpError handles main frame >= 400 with shared errorDialog
  assert.match(activity, /public void onReceivedHttpError\(WebView view, WebResourceRequest request, WebResourceResponse errorResponse\)/);
  assert.match(activity, /request\.isForMainFrame\(\)/);
  assert.match(activity, /statusCode\s*<\s*400/);
  assert.match(activity, /showSiteErrorDialog\(view,\s*failedUrl,\s*detail\)/);

  // V36: pendingBack watchdog timeout + cleared in onPageStarted, onPause, onDestroy
  assert.match(activity, /BACK_EVAL_TIMEOUT_MS\s*=\s*1000L/);
  assert.match(activity, /main\.postDelayed\(timeout,\s*BACK_EVAL_TIMEOUT_MS\)/);
  assert.match(activity, /onPageStarted[\s\S]{0,180}clearPendingBack\(\)/);
  assert.match(activity, /onPause\(\)\s*\{[\s\S]{0,80}clearPendingBack\(\)/);
  assert.match(activity, /onDestroy\(\)\s*\{[\s\S]{0,120}clearPendingBack\(\)/);

  // V37: <service> regex supports namespace prefixes and attributes
  assert.ok(dlna.includes('Pattern.compile("<(?:\\\\w+:)?service(?:\\\\s[^>]*?)?>(.*?)</(?:\\\\w+:)?service>"')
    || dlna.includes('Pattern.compile("<(?:\\\\w+:)?service(?:\\\\s[^>]*)?>(.*?)</(?:\\\\w+:)?service>"'));
  assert.match(dlna, /STOP_HTTP_TIMEOUT_MS\s*=\s*2000/);
});
