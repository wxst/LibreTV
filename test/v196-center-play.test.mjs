import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function readProjectFile(relativePath) {
  return fs.readFile(path.join(rootDir, relativePath), 'utf8');
}

function extractConstStatement(source, name) {
  const start = source.indexOf(`const ${name} =`);
  assert.ok(start >= 0, `Could not find const ${name}`);
  const end = source.indexOf(';', start);
  assert.ok(end > start, `Could not find end of const ${name}`);
  return source.slice(start, end + 1);
}

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `Could not find function ${name}`);
  const braceStart = source.indexOf('{', start);
  assert.ok(braceStart > start, `Could not find opening brace for ${name}`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Could not find closing brace for ${name}`);
}

function createFakeElement(tagName, classes = []) {
  const listeners = new Map();
  const classSet = new Set(classes);
  const el = {
    tagName: tagName.toUpperCase(),
    parentElement: null,
    children: [],
    appendChild(child) {
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    matches(selector) {
      return selector
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
        .some(part => {
          if (part.startsWith('.')) return classSet.has(part.slice(1));
          return part.toUpperCase() === el.tagName;
        });
    },
    closest(selector) {
      let cur = el;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    _listeners: listeners,
    addEventListener(type, handler, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      if (!listeners.has(key)) listeners.set(key, []);
      listeners.get(key).push(handler);
    },
    removeEventListener(type, handler, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      const list = listeners.get(key);
      if (!list) return;
      const idx = list.indexOf(handler);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatch(type, event) {
      const chain = [];
      let cur = el;
      while (cur) {
        chain.unshift(cur);
        cur = cur.parentElement;
      }
      let stopped = false;
      let stoppedImmediate = false;
      let defaultPrevented = false;
      const evt = {
        ...event,
        target: el,
        get defaultPrevented() { return defaultPrevented; },
        get propagationStopped() { return stopped; },
        get immediatePropagationStopped() { return stoppedImmediate; },
        preventDefault() { defaultPrevented = true; },
        stopPropagation() { stopped = true; },
        stopImmediatePropagation() { stopped = true; stoppedImmediate = true; }
      };
      for (const node of chain) {
        const list = [...(node._listeners.get(`${type}:true`) || [])];
        for (const fn of list) {
          fn(evt);
          if (stoppedImmediate) return evt;
        }
        if (stopped) return evt;
      }
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        const node = chain[i];
        const list = [...(node._listeners.get(`${type}:false`) || [])];
        for (const fn of list) {
          fn(evt);
          if (stoppedImmediate) return evt;
        }
        if (stopped) return evt;
      }
      return evt;
    }
  };
  return el;
}

test('v1.9.6 center play button (.art-state) is excluded from surface capture and long press', async () => {
  const playerSrc = await readProjectFile('js/player.js');
  const enhancementsSrc = await readProjectFile('js/player-enhancements.js');

  const snippet = [
    extractConstStatement(playerSrc, 'LONG_PRESS_EXCLUDED_SELECTOR'),
    extractConstStatement(playerSrc, 'PLAYER_SURFACE_INTERACTIVE_SELECTOR'),
    extractFunction(playerSrc, 'shouldIgnorePlayerSurfaceToggle'),
    extractFunction(playerSrc, 'togglePlaybackFromSurface'),
    extractFunction(playerSrc, 'setupPlayerSurfaceToggle')
  ].join('\n\n');

  const playerEl = createFakeElement('div', ['art-video-player']);
  const videoEl = createFakeElement('video', ['art-video']);
  videoEl.paused = true;
  const maskEl = createFakeElement('div', ['art-mask']);
  const stateEl = createFakeElement('div', ['art-state']);
  const svgEl = createFakeElement('svg');
  const pathEl = createFakeElement('path');
  svgEl.appendChild(pathEl);
  stateEl.appendChild(svgEl);
  maskEl.appendChild(stateEl);
  playerEl.appendChild(videoEl);
  playerEl.appendChild(maskEl);

  let playCalls = 0;
  let toggleCalls = 0;
  let controlShows = [];
  const timers = [];

  const sandbox = {
    console,
    art: {
      template: { $player: playerEl },
      video: videoEl,
      controls: {
        _show: true,
        get show() { return this._show; },
        set show(v) { this._show = v; controlShows.push(v); }
      },
      play() { playCalls += 1; },
      toggle() { toggleCalls += 1; }
    },
    playerSurfaceCleanup: null,
    mobileFullscreenInteraction: null,
    document: { getElementById: () => playerEl },
    window: { PlayerEnhancements: {} },
    isMobilePlaybackDevice: () => true,
    showShortcutHint() {},
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout() {}
  };
  vm.createContext(sandbox);
  vm.runInContext(enhancementsSrc, sandbox);
  vm.runInContext(snippet, sandbox);

  stateEl.addEventListener('click', () => sandbox.art.play(), false);

  assert.match(sandbox.eval?.('LONG_PRESS_EXCLUDED_SELECTOR') ?? vm.runInContext('LONG_PRESS_EXCLUDED_SELECTOR', sandbox), /\.art-state/);
  assert.equal(sandbox.shouldIgnorePlayerSurfaceToggle({ target: pathEl }), true);
  assert.equal(sandbox.shouldIgnorePlayerSurfaceToggle({ target: videoEl }), false);

  sandbox.setupPlayerSurfaceToggle();

  // Touch tap on <path> inside .art-state must not be swallowed and must invoke art.play() synchronously.
  pathEl.dispatch('pointerdown', { pointerType: 'touch' });
  const touchEvt = pathEl.dispatch('click', { pointerType: 'touch', detail: 1 });
  assert.equal(touchEvt.defaultPrevented, false);
  assert.equal(touchEvt.propagationStopped, false);
  assert.equal(touchEvt.immediatePropagationStopped, false);
  assert.equal(playCalls, 1);
  assert.equal(toggleCalls, 0);

  // Mouse click on <path> inside .art-state must likewise pass through cleanly.
  pathEl.dispatch('pointerdown', { pointerType: 'mouse' });
  const mouseEvt = pathEl.dispatch('click', { pointerType: 'mouse', detail: 1 });
  assert.equal(mouseEvt.defaultPrevented, false);
  assert.equal(mouseEvt.propagationStopped, false);
  assert.equal(playCalls, 2);
  assert.equal(toggleCalls, 0);

  // Touch tap directly on <video> must still be consumed and toggle controls after the tap delay.
  videoEl.dispatch('pointerdown', { pointerType: 'touch' });
  const videoEvt = videoEl.dispatch('click', { pointerType: 'touch', detail: 1 });
  assert.equal(videoEvt.defaultPrevented, true);
  assert.equal(videoEvt.immediatePropagationStopped, true);
  assert.equal(playCalls, 2);
  assert.ok(timers.length > 0);
  timers.shift()();
  assert.deepEqual(controlShows, [false]);
});

test('v1.9.6 tryStartPlayback only shows muted notice on success and restores unmuted when muted play fails', async () => {
  const playerSrc = await readProjectFile('js/player.js');
  const enhancementsSrc = await readProjectFile('js/player-enhancements.js');
  const tryStartFn = extractFunction(playerSrc, 'tryStartPlayback');

  async function runScenario(playImpl) {
    let noticeCount = 0;
    const video = {
      muted: false,
      play() { return playImpl(this); }
    };
    const sandbox = {
      console,
      window: {},
      art: {
        video,
        get muted() { return video.muted; },
        set muted(v) { video.muted = v; }
      },
      showAutoplayMutedNotice() { noticeCount += 1; }
    };
    vm.createContext(sandbox);
    vm.runInContext(enhancementsSrc, sandbox);
    vm.runInContext(tryStartFn, sandbox);
    const result = await sandbox.tryStartPlayback();
    return { result, muted: video.muted, noticeCount };
  }

  // Case 1: unmuted blocked, muted succeeds -> stays muted and shows notice once.
  const okMuted = await runScenario(v => (
    v.muted ? Promise.resolve() : Promise.reject({ name: 'NotAllowedError' })
  ));
  assert.deepEqual(okMuted, { result: true, muted: true, noticeCount: 1 });

  // Case 2: both unmuted and muted blocked (e.g. WeChat) -> unmuted restored, no bogus notice.
  const bothBlocked = await runScenario(() => Promise.reject({ name: 'NotAllowedError' }));
  assert.deepEqual(bothBlocked, { result: false, muted: false, noticeCount: 0 });

  // Case 3: AbortError -> never muting, no notice.
  const aborted = await runScenario(() => Promise.reject({ name: 'AbortError' }));
  assert.deepEqual(aborted, { result: false, muted: false, noticeCount: 0 });
});
