import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function makeFakeTimers() {
  let nextId = 1;
  let now = 0;
  const tasks = new Map();
  return {
    get now() { return now; },
    get pendingCount() { return tasks.size; },
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      tasks.set(id, { fn, at: now + Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const [id, task] of tasks.entries()) {
          if (task.at <= target && (!earliest || task.at < earliest.task.at)) {
            earliest = { id, task };
          }
        }
        if (!earliest) break;
        now = earliest.task.at;
        tasks.delete(earliest.id);
        earliest.task.fn();
      }
      now = target;
    }
  };
}

function makeFakeCastElement(tag = 'div') {
  const classes = new Set();
  const listeners = new Map();
  const attrs = new Map();
  const children = [];
  const el = {
    tagName: tag.toUpperCase(),
    hidden: false,
    disabled: false,
    innerHTML: '',
    textContent: '',
    src: '',
    readyState: 0,
    duration: NaN,
    currentTime: 0,
    muted: false,
    dataset: {},
    children,
    parentNode: null,
    nextSibling: null,
    loadCalls: 0,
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
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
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
    appendChild(child) {
      child.parentNode = el;
      children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      child.parentNode = el;
      const idx = children.indexOf(ref);
      if (idx >= 0) children.splice(idx, 0, child);
      else children.push(child);
      return child;
    },
    remove() {
      if (!el.parentNode) return;
      el.parentNode.children = el.parentNode.children.filter(c => c !== el);
      el.parentNode = null;
    },
    querySelector(sel) {
      if (!el._sub) el._sub = new Map();
      if (!el._sub.has(sel)) el._sub.set(sel, makeFakeCastElement('div'));
      return el._sub.get(sel);
    },
    load() {
      el.loadCalls += 1;
    },
    play() {
      return Promise.resolve();
    }
  };
  return el;
}

// ---------------------------------------------------------------------------
// 1. js/player-download.js (P1 #7)
// ---------------------------------------------------------------------------

test('v1.10.3 player-download resets BYTERANGE rangeEnd on URI change, non-range segment, and DISCONTINUITY', async () => {
  const src = await read('js/player-download.js');
  const sandbox = { window: {}, console, URL, TextDecoder };
  vm.runInNewContext(src, sandbox);
  const { parsePlaylist } = sandbox.window.PlayerDownload.logic;

  const { segments } = parsePlaylist(`#EXTM3U
#EXT-X-BYTERANGE:1000@720
media1.m4s
#EXT-X-BYTERANGE:500
media1.m4s
#EXT-X-BYTERANGE:400
media2.m4s
#EXT-X-DISCONTINUITY
#EXT-X-BYTERANGE:300
media2.m4s
#EXTINF:2,
plain.ts
#EXT-X-BYTERANGE:200
media2.m4s
#EXT-X-ENDLIST`, 'https://cdn.example/v/index.m3u8');

  assert.equal(segments.length, 6);
  assert.deepEqual(plain(segments[0].byterange), { start: 720, end: 1719 });
  assert.deepEqual(plain(segments[1].byterange), { start: 1720, end: 2219 }, 'same URI continues previous end');
  assert.deepEqual(plain(segments[2].byterange), { start: 0, end: 399 }, 'URI change must reset rangeEnd');
  assert.deepEqual(plain(segments[3].byterange), { start: 0, end: 299 }, 'DISCONTINUITY must reset rangeEnd even for same URI');
  assert.equal(segments[3].discontinuity, true);
  assert.equal(segments[4].byterange, null);
  assert.deepEqual(plain(segments[5].byterange), { start: 0, end: 199 }, 'non-byterange segment must reset rangeEnd');
});

test('v1.10.3 player-download fetchBytes applies 15s standalone timeout and cleans up after body read', async () => {
  const src = await read('js/player-download.js');
  const timers = makeFakeTimers();
  let segAttempts = 0;
  const abortedAttempts = [];
  const written = [];

  const sandbox = {
    console,
    URL,
    Blob,
    Uint8Array,
    TextDecoder,
    TextEncoder,
    AbortController,
    DOMException,
    setTimeout: (fn, ms) => timers.setTimeout(fn, ms),
    clearTimeout: id => timers.clearTimeout(id),
    document: {
      createElement: () => ({ click() {}, remove() {} }),
      body: { appendChild() {} }
    },
    window: {
      location: { origin: 'https://tv.example' },
      PlayerUrlUtils: { isM3u8Url: u => String(u).includes('.m3u8') },
      showSaveFilePicker: async () => ({
        createWritable: async () => ({
          write: async chunk => written.push(chunk),
          close: async () => {},
          abort: async () => {}
        })
      })
    },
    fetch(url, opts) {
      if (String(url).endsWith('index.m3u8')) {
        const body = new TextEncoder().encode('#EXTM3U\n#EXTINF:2,\nseg0.ts\n#EXT-X-ENDLIST\n');
        return Promise.resolve({
          ok: true,
          status: 200,
          url,
          headers: new Map(),
          async arrayBuffer() { return body.buffer; }
        });
      }
      segAttempts += 1;
      const attempt = segAttempts;
      return new Promise((_, reject) => {
        opts.signal.addEventListener('abort', () => {
          abortedAttempts.push(attempt);
          reject(opts.signal.reason || new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
    }
  };
  vm.runInNewContext(src, sandbox);

  const job = sandbox.window.PlayerDownload.logic.createJob({
    url: 'https://cdn.example/index.m3u8',
    fileName: 'timeout-ep',
    filterAds: false,
    format: 'ts'
  });

  // Drain microtasks and step through 4 attempts (15s timeout + 800/1600/3200ms backoff)
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  assert.equal(segAttempts, 1);
  timers.advance(14999);
  await flush();
  assert.equal(abortedAttempts.length, 0, 'segment must not abort before 15000ms');
  timers.advance(1);
  await flush();
  assert.deepEqual(abortedAttempts, [1]);

  timers.advance(800);
  await flush();
  assert.equal(segAttempts, 2);
  timers.advance(15000);
  await flush();
  timers.advance(1600);
  await flush();
  assert.equal(segAttempts, 3);
  timers.advance(15000);
  await flush();
  timers.advance(3200);
  await flush();
  assert.equal(segAttempts, 4);
  timers.advance(15000);

  await assert.rejects(job.promise, /超时/);
  assert.deepEqual(abortedAttempts, [1, 2, 3, 4]);
  assert.equal(timers.pendingCount, 0, 'no leaked timeout timers may remain');
  assert.equal(written.length, 0);
});

test('v1.10.3 player-download delegates segment timeout to SourceUtils.linkSignals when present', async () => {
  const src = await read('js/player-download.js');
  const linkCalls = [];
  const events = [];

  const sandbox = {
    console,
    URL,
    Uint8Array,
    TextDecoder,
    TextEncoder,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    window: {
      location: { origin: 'https://tv.example' },
      PlayerUrlUtils: { isM3u8Url: u => String(u).includes('.m3u8') },
      SourceUtils: {
        linkSignals(signals, timeoutMs) {
          const controller = new AbortController();
          const call = { signals, timeoutMs, cleaned: false };
          linkCalls.push(call);
          return {
            signal: controller.signal,
            timedOut: () => false,
            cleanup() {
              call.cleaned = true;
              events.push('cleanup');
            }
          };
        }
      },
      showSaveFilePicker: async () => ({
        createWritable: async () => ({
          write: async () => {},
          close: async () => {},
          abort: async () => {}
        })
      })
    },
    async fetch(url) {
      if (String(url).endsWith('index.m3u8')) {
        const body = new TextEncoder().encode('#EXTM3U\n#EXTINF:2,\nseg0.ts\n#EXT-X-ENDLIST\n');
        return {
          ok: true,
          status: 200,
          url,
          headers: new Map(),
          async arrayBuffer() {
            events.push('arrayBuffer:playlist');
            return body.buffer;
          }
        };
      }
      const body = new Uint8Array([1, 2, 3]);
      return {
        ok: true,
        status: 200,
        url,
        headers: new Map(),
        async arrayBuffer() {
          events.push('arrayBuffer:seg');
          return body.buffer;
        }
      };
    }
  };
  vm.runInNewContext(src, sandbox);

  const result = await sandbox.window.PlayerDownload.logic.createJob({
    url: 'https://cdn.example/index.m3u8',
    fileName: 'linked',
    filterAds: false,
    format: 'ts'
  }).promise;

  assert.equal(result.segments, 1);
  assert.equal(linkCalls.length, 2);
  assert.ok(linkCalls.every(c => c.timeoutMs === 15000), 'must pass 15000ms timeout to SourceUtils.linkSignals');
  assert.ok(linkCalls.every(c => c.cleaned), 'must call cleanup() for every request');
  assert.deepEqual(events, ['arrayBuffer:playlist', 'cleanup', 'arrayBuffer:seg', 'cleanup']);
});

test('v1.10.3 player-download evicts failed AES-128 key promise from cache so later segment retries key fetch', async () => {
  const src = await read('js/player-download.js');
  let keyFetches = 0;
  let releaseSeg1;
  const seg1Gate = new Promise(resolve => { releaseSeg1 = resolve; });

  const sandbox = {
    console,
    URL,
    Uint8Array,
    TextDecoder,
    TextEncoder,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    crypto: {
      subtle: {
        async importKey(_fmt, raw) { return { raw }; },
        async decrypt(_alg, _key, bytes) { return bytes; }
      }
    },
    window: {
      location: { origin: 'https://tv.example' },
      PlayerUrlUtils: { isM3u8Url: u => String(u).includes('.m3u8') },
      showSaveFilePicker: async () => ({
        createWritable: async () => ({
          write: async () => {},
          close: async () => {},
          abort: async () => {}
        })
      })
    },
    async fetch(url) {
      const target = String(url);
      if (target.endsWith('index.m3u8')) {
        const body = new TextEncoder().encode(
          '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k1.key"\n#EXTINF:2,\nseg0.ts\n#EXTINF:2,\nseg1.ts\n#EXT-X-ENDLIST\n'
        );
        return { ok: true, status: 200, url, headers: new Map(), async arrayBuffer() { return body.buffer; } };
      }
      if (target.endsWith('k1.key')) {
        keyFetches += 1;
        if (keyFetches === 1) {
          return {
            ok: false,
            status: 404,
            url,
            headers: new Map(),
            body: {
              async cancel() {
                // Release seg1 right after the first key fetch fails and before job abort propagates.
                releaseSeg1();
              }
            }
          };
        }
        const keyBytes = new Uint8Array(16).fill(1);
        return { ok: true, status: 200, url, headers: new Map(), async arrayBuffer() { return keyBytes.buffer; } };
      }
      if (target.endsWith('seg1.ts')) {
        await seg1Gate;
      }
      const data = new Uint8Array(16).fill(2);
      return { ok: true, status: 200, url, headers: new Map(), async arrayBuffer() { return data.buffer; } };
    }
  };
  vm.runInNewContext(src, sandbox);

  await assert.rejects(
    sandbox.window.PlayerDownload.logic.createJob({
      url: 'https://cdn.example/index.m3u8',
      fileName: 'aes-ep',
      filterAds: false,
      format: 'ts'
    }).promise,
    /HTTP 404/
  );
  assert.equal(keyFetches, 2, 'failed key promise must be deleted from cache so next segment re-fetches k1.key');
});

test('v1.10.3 player-download direct anchor fallback sets target=_blank and rel=noopener noreferrer', async () => {
  const src = await read('js/player-download.js');
  const createdLinks = [];
  const sandbox = {
    console,
    URL,
    TextDecoder,
    AbortController,
    DOMException,
    window: {
      location: { origin: 'https://tv.example' },
      PlayerUrlUtils: { isM3u8Url: u => String(u).includes('.m3u8') }
    },
    document: {
      createElement(tag) {
        const node = {
          tagName: tag.toUpperCase(),
          href: '',
          download: '',
          target: '',
          rel: '',
          clicked: false,
          removed: false,
          click() { node.clicked = true; },
          remove() { node.removed = true; }
        };
        createdLinks.push(node);
        return node;
      },
      body: { appendChild() {} }
    }
  };
  vm.runInNewContext(src, sandbox);

  const result = await sandbox.window.PlayerDownload.logic.createJob({
    url: 'https://other-cdn.example/movie.mp4',
    fileName: '测试电影'
  }).promise;

  assert.equal(result.direct, true);
  assert.equal(createdLinks.length, 1);
  assert.equal(createdLinks[0].href, 'https://other-cdn.example/movie.mp4');
  assert.equal(createdLinks[0].download, '测试电影.mp4');
  assert.equal(createdLinks[0].target, '_blank');
  assert.equal(createdLinks[0].rel, 'noopener noreferrer');
  assert.equal(createdLinks[0].clicked, true);
  assert.equal(createdLinks[0].removed, true);
});

test('v1.10.3 player-download checks first 3 segments before failing remux and keeps only the first initSegment', async () => {
  const src = await read('js/player-download.js');

  function makeEnv({ playlistLines, emitFromSegment, failAll = false }) {
    const written = [];
    const initSegmentsSeen = [];
    const createSandbox = () => {
      let currentPush = -1;
      class FakeTransmuxer {
        constructor() { this.handlers = {}; }
        on(ev, fn) { this.handlers[ev] = fn; }
        push(bytes) { currentPush = bytes[0]; }
        flush() {
          if (failAll) return;
          if (currentPush >= emitFromSegment) {
            const init = new Uint8Array([0xF0, currentPush]);
            const data = new Uint8Array([0xD0, currentPush]);
            initSegmentsSeen.push(Array.from(init));
            this.handlers.data?.({ initSegment: init, data });
          }
        }
      }
      return {
        console,
        URL,
        Uint8Array,
        TextDecoder,
        TextEncoder,
        AbortController,
        DOMException,
        setTimeout,
        clearTimeout,
        window: {
          location: { origin: 'https://tv.example' },
          PlayerUrlUtils: { isM3u8Url: u => String(u).includes('.m3u8') },
          muxjs: { Transmuxer: FakeTransmuxer },
          showSaveFilePicker: async () => ({
            createWritable: async () => ({
              write: async chunk => written.push(Array.from(chunk)),
              close: async () => {},
              abort: async () => {}
            })
          })
        },
        async fetch(url) {
          const target = String(url);
          if (target.endsWith('index.m3u8')) {
            const body = new TextEncoder().encode(playlistLines);
            return { ok: true, status: 200, url, headers: new Map(), async arrayBuffer() { return body.buffer; } };
          }
          const match = /seg(\d+)\.ts$/.exec(target);
          const idx = Number(match[1]);
          const data = new Uint8Array([idx]);
          return { ok: true, status: 200, url, headers: new Map(), async arrayBuffer() { return data.buffer; } };
        }
      };
    };
    const sandbox = createSandbox();
    vm.runInNewContext(src, sandbox);
    return { logic: sandbox.window.PlayerDownload.logic, written, initSegmentsSeen };
  }

  // Segment 0 empty, segment 1 starts outputting, segment 2 has discontinuity:
  // must succeed AND must keep only the first initSegment (constraint #1).
  const okEnv = makeEnv({
    playlistLines: '#EXTM3U\n#EXTINF:2,\nseg0.ts\n#EXTINF:2,\nseg1.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:2,\nseg2.ts\n#EXT-X-ENDLIST\n',
    emitFromSegment: 1
  });
  const okResult = await okEnv.logic.createJob({
    url: 'https://cdn.example/index.m3u8',
    fileName: 'late-start',
    filterAds: false,
    format: 'mp4'
  }).promise;
  assert.equal(okResult.segments, 3);
  assert.equal(okEnv.initSegmentsSeen.length, 2);
  assert.deepEqual(okEnv.written, [[0xF0, 1], [0xD0, 1], [0xD0, 2]], 'must write only the first initSegment across discontinuity');

  // All first 3 segments produce nothing -> fails with canSaveAsTs: true
  const fail3Env = makeEnv({
    playlistLines: '#EXTM3U\n#EXTINF:2,\nseg0.ts\n#EXTINF:2,\nseg1.ts\n#EXTINF:2,\nseg2.ts\n#EXTINF:2,\nseg3.ts\n#EXT-X-ENDLIST\n',
    failAll: true
  });
  await assert.rejects(
    fail3Env.logic.createJob({
      url: 'https://cdn.example/index.m3u8',
      fileName: 'hevc',
      filterAds: false,
      format: 'mp4'
    }).promise,
    err => /无法转成 MP4/.test(err.message) && err.canSaveAsTs === true
  );

  // Short 1-segment playlist producing nothing -> fails at end of playlist with canSaveAsTs: true
  const fail1Env = makeEnv({
    playlistLines: '#EXTM3U\n#EXTINF:2,\nseg0.ts\n#EXT-X-ENDLIST\n',
    failAll: true
  });
  await assert.rejects(
    fail1Env.logic.createJob({
      url: 'https://cdn.example/index.m3u8',
      fileName: 'short-hevc',
      filterAds: false,
      format: 'mp4'
    }).promise,
    err => /无法转成 MP4/.test(err.message) && err.canSaveAsTs === true
  );
});

// ---------------------------------------------------------------------------
// 2. js/app-cast.js (P1 #8)
// ---------------------------------------------------------------------------

function loadAppCast(castSrc, { controlImpl } = {}) {
  const timers = makeFakeTimers();
  const toasts = [];
  const calls = [];
  const anchor = makeFakeCastElement('div');
  const body = makeFakeCastElement('body');
  body.appendChild(anchor);
  let castApi = null;
  const sandbox = {
    console,
    URL,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    document: {
      body,
      getElementById: id => (id === 'playerContainer' ? anchor : null),
      createElement: tag => makeFakeCastElement(tag)
    },
    window: {
      location: { origin: 'https://tv.example', href: 'https://tv.example/player.html' },
      isPasswordProtected: () => false,
      showToast: (msg, type) => toasts.push({ msg, type }),
      LibreTVApp: {
        version: () => '1.2.3',
        discover() {},
        control(deviceId, action, url, title, seconds, seq) {
          const entry = { deviceId, action, url, title, seconds, seq };
          calls.push(entry);
          return controlImpl?.(entry, castApi);
        }
      }
    }
  };
  sandbox.window.window = sandbox.window;
  vm.createContext(sandbox);
  vm.runInContext(castSrc, sandbox);
  castApi = sandbox.window.LibreTVCast;
  return { cast: castApi, timers, toasts, calls, body };
}

function pickCastDevice(env, index) {
  const panel = env.body.children.find(el => el.classList.contains('cast-panel-backdrop'));
  const btn = { dataset: { index: String(index) } };
  panel.dispatch('click', { target: { closest: sel => (sel === '.cast-device' ? btn : null) } });
}

test('v1.10.3 app-cast stops previous device before casting to a different TV without blocking on stop errors', async () => {
  const castSrc = await read('js/app-cast.js');
  const devices = [
    { id: 'tvA', name: '客厅电视' },
    { id: 'tvB', name: '卧室电视' }
  ];

  // Normal switch: sends stop to tvA then play to tvB; ignores tvA stop callback (sync or async)
  const env = loadAppCast(castSrc, {
    controlImpl(entry, cast) {
      if (entry.deviceId === 'tvA' && entry.action === 'stop') {
        // Synchronous stop callback must not corrupt tvB state.
        cast.onResult({ action: 'stop', deviceId: 'tvA', seq: entry.seq, ok: true });
      }
    }
  });
  env.cast.open({ url: 'https://cdn.example/ep1.m3u8', title: '第1集' });
  env.cast.onDevices({ devices });
  pickCastDevice(env, 0);
  env.cast.onResult({ action: 'play', deviceId: 'tvA', seq: env.calls[0].seq, ok: true });

  // Switch directly from active tvA to tvB
  env.cast.open({ url: 'https://cdn.example/ep1.m3u8', title: '第1集' });
  env.cast.onDevices({ devices });
  pickCastDevice(env, 1);

  assert.equal(env.calls.length, 3);
  assert.equal(env.calls[1].deviceId, 'tvA');
  assert.equal(env.calls[1].action, 'stop');
  assert.equal(env.calls[2].deviceId, 'tvB');
  assert.equal(env.calls[2].action, 'play');
  assert.ok(env.calls[2].seq > env.calls[1].seq);
  assert.equal(env.cast.active, true);

  // Late async stop failure from tvA must not disconnect tvB
  env.cast.onResult({ action: 'stop', deviceId: 'tvA', seq: env.calls[1].seq, ok: false, error: 'offline' });
  assert.equal(env.cast.active, true);
  env.cast.onResult({ action: 'play', deviceId: 'tvB', seq: env.calls[2].seq, ok: true });
  assert.equal(env.cast.active, true);

  // follow() on same tvB must NOT send stop
  env.cast.follow({ url: 'https://cdn.example/ep2.m3u8', title: '第2集' });
  assert.equal(env.calls.length, 4);
  assert.equal(env.calls[3].deviceId, 'tvB');
  assert.equal(env.calls[3].action, 'play');

  // Old device throwing during stop must silently degrade and still cast to new device
  const throwEnv = loadAppCast(castSrc, {
    controlImpl(entry) {
      if (entry.deviceId === 'tvA' && entry.action === 'stop') {
        throw new Error('tvA socket broken');
      }
    }
  });
  throwEnv.cast.open({ url: 'https://cdn.example/ep1.m3u8', title: '第1集' });
  throwEnv.cast.onDevices({ devices });
  pickCastDevice(throwEnv, 0);
  throwEnv.cast.onResult({ action: 'play', deviceId: 'tvA', seq: throwEnv.calls[0].seq, ok: true });
  throwEnv.cast.open({ url: 'https://cdn.example/ep1.m3u8', title: '第1集' });
  throwEnv.cast.onDevices({ devices });
  pickCastDevice(throwEnv, 1);
  assert.equal(throwEnv.calls.length, 3);
  assert.equal(throwEnv.calls[1].deviceId, 'tvA');
  assert.equal(throwEnv.calls[1].action, 'stop');
  assert.equal(throwEnv.calls[2].deviceId, 'tvB');
  assert.equal(throwEnv.calls[2].action, 'play');
  assert.equal(throwEnv.cast.active, true);
  assert.equal(throwEnv.toasts.filter(t => t.type === 'error').length, 0);

  // If stop is already in flight for tvA, switching to tvB must not send a duplicate stop
  const dupEnv = loadAppCast(castSrc);
  dupEnv.cast.open({ url: 'https://cdn.example/ep1.m3u8', title: '第1集' });
  dupEnv.cast.onDevices({ devices });
  pickCastDevice(dupEnv, 0);
  dupEnv.cast.onResult({ action: 'play', deviceId: 'tvA', seq: dupEnv.calls[0].seq, ok: true });
  dupEnv.cast.stop();
  dupEnv.cast.open({ url: 'https://cdn.example/ep1.m3u8', title: '第1集' });
  dupEnv.cast.onDevices({ devices });
  pickCastDevice(dupEnv, 1);
  assert.deepEqual(
    dupEnv.calls.map(c => `${c.deviceId}:${c.action}`),
    ['tvA:play', 'tvA:stop', 'tvB:play']
  );
});

// ---------------------------------------------------------------------------
// 3. js/cast-receiver.js (P1 #8)
// ---------------------------------------------------------------------------

async function loadCastReceiver({ search, fetchImpl, rejectInitialSeek = false }) {
  const [enhSrc, castSrc] = await Promise.all([
    read('js/player-enhancements.js'),
    read('js/cast-receiver.js')
  ]);
  const timers = makeFakeTimers();
  const statusEl = { textContent: '' };
  const titleEl = { textContent: '' };
  const videoEl = makeFakeCastElement('video');
  const windowListeners = new Map();
  let currentTimeBacking = 0;
  let blockSeekUntilCanPlay = rejectInitialSeek;

  Object.defineProperty(videoEl, 'currentTime', {
    get() { return currentTimeBacking; },
    set(value) {
      if (blockSeekUntilCanPlay) return;
      currentTimeBacking = value;
    }
  });
  const origLoad = videoEl.load;
  videoEl.load = () => {
    currentTimeBacking = 0; // mimic browser resetting media timeline on load()
    origLoad();
  };

  const loc = { origin: 'https://tv.example', search };
  const sandbox = {
    URL,
    URLSearchParams,
    console,
    AbortController,
    Date: { now: () => timers.now },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetch: fetchImpl || (async () => ({ status: 503 })),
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
  return {
    videoEl,
    statusEl,
    timers,
    loc,
    windowListeners,
    setCurrentTime(value) { currentTimeBacking = value; },
    allowSeek() { blockSeekUntilCanPlay = false; },
    init() { sandbox.window.initCastReceiver(); }
  };
}

test('v1.10.3 cast-receiver preserves currentTime across non-HLS retries and falls back to canplay seek', async () => {
  const env = await loadCastReceiver({
    search: `?url=${encodeURIComponent('https://cdn.example/movie.mp4')}&position=30`
  });
  env.videoEl.duration = 300;
  env.init();
  env.videoEl.dispatch('loadedmetadata');
  assert.equal(env.videoEl.currentTime, 30);

  // Advance playback to 125.5s, then hit two consecutive network errors
  env.setCurrentTime(125.5);
  env.videoEl.dispatch('timeupdate');
  env.videoEl.dispatch('error');
  env.timers.advance(1000);
  assert.equal(env.videoEl.currentTime, 0, 'video.load() resets element currentTime');
  assert.equal(env.videoEl.loadCalls, 2);

  // Second error before loadedmetadata must still retain 125.5s
  env.videoEl.dispatch('error');
  env.timers.advance(2000);
  assert.equal(env.videoEl.loadCalls, 3);

  env.videoEl.dispatch('loadedmetadata');
  assert.equal(env.videoEl.currentTime, 125.5, 'retry recovery must seek back to pre-error currentTime');

  // If browser ignores seek on loadedmetadata, canplay retries the seek cleanly
  const canplayEnv = await loadCastReceiver({
    search: `?url=${encodeURIComponent('https://cdn.example/movie.mp4')}&position=45`,
    rejectInitialSeek: true
  });
  canplayEnv.videoEl.duration = 200;
  canplayEnv.init();
  canplayEnv.videoEl.dispatch('loadedmetadata');
  assert.equal(canplayEnv.videoEl.currentTime, 0);
  canplayEnv.allowSeek();
  canplayEnv.videoEl.dispatch('canplay');
  assert.equal(canplayEnv.videoEl.currentTime, 45);
});

test('v1.10.3 cast-receiver times out proxy HEAD probe after 5s and keeps 405 on retry path', async () => {
  const headSignals = [];
  let headStatus = 405;
  let hangHead = false;
  const env = await loadCastReceiver({
    search: `?url=${encodeURIComponent('/proxy/https%3A%2F%2Fcdn.example%2Fvideo.mp4')}&position=20`,
    fetchImpl(_url, opts) {
      headSignals.push(opts?.signal);
      if (hangHead) {
        return new Promise((_, reject) => {
          opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return Promise.resolve({ status: headStatus });
    }
  });

  env.videoEl.duration = 300;
  env.init();
  env.videoEl.dispatch('loadedmetadata');
  assert.equal(env.videoEl.currentTime, 20);
  env.setCurrentTime(88);
  env.videoEl.dispatch('timeupdate');

  // 1) HEAD 405 must NOT be treated as dead; it must retry and restore 88s (constraint #2)
  env.videoEl.dispatch('error');
  await new Promise(resolve => setImmediate(resolve));
  assert.match(env.statusEl.textContent, /恢复/);
  env.timers.advance(1000);
  assert.equal(env.videoEl.loadCalls, 2);
  env.videoEl.dispatch('loadedmetadata');
  assert.equal(env.videoEl.currentTime, 88);
  assert.equal(env.timers.pendingCount, 0);

  // 2) Hanging HEAD aborts after 5000ms and falls through to retry preserving 88s
  hangHead = true;
  env.videoEl.dispatch('error');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(headSignals[1]?.aborted, false);
  env.timers.advance(4999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(headSignals[1]?.aborted, false);
  env.timers.advance(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(headSignals[1]?.aborted, true, 'HEAD probe must abort at 5000ms');
  assert.match(env.statusEl.textContent, /恢复/);
  env.timers.advance(1000);
  assert.equal(env.videoEl.loadCalls, 2);
  env.timers.advance(1000);
  assert.equal(env.videoEl.loadCalls, 3);
  env.videoEl.dispatch('loadedmetadata');
  assert.equal(env.videoEl.currentTime, 88);

  // 3) pagehide aborts in-flight HEAD, clears timers, and removes all non-HLS listeners
  env.videoEl.dispatch('error');
  await new Promise(resolve => setImmediate(resolve));
  const pendingSignal = headSignals[2];
  assert.equal(pendingSignal?.aborted, false);
  for (const fn of env.windowListeners.get('pagehide') || []) fn();
  assert.equal(pendingSignal?.aborted, true);
  assert.equal(env.timers.pendingCount, 0);
  assert.equal(env.videoEl.listenerCount('error'), 0);
  assert.equal(env.videoEl.listenerCount('loadedmetadata'), 0);
  assert.equal(env.videoEl.listenerCount('canplay'), 0);
  assert.equal(env.videoEl.listenerCount('timeupdate'), 0);
});
