import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => fs.readFile(path.join(rootDir, rel), 'utf8');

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

function createFakeElement(tagName, { id = '', classes = [], attrs = {} } = {}) {
  const listeners = new Map();
  const classSet = new Set(classes);
  const attrMap = new Map(Object.entries(attrs));
  const dataset = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      dataset[camel] = String(v);
    }
  }
  const el = {
    tagName: tagName.toUpperCase(),
    id,
    dataset,
    parentElement: null,
    children: [],
    style: {},
    innerHTML: '',
    textContent: '',
    get className() { return [...classSet].join(' '); },
    set className(value) {
      classSet.clear();
      String(value || '').split(/\s+/).filter(Boolean).forEach(n => classSet.add(n));
    },
    classList: {
      add(...names) { names.forEach(n => classSet.add(n)); },
      remove(...names) { names.forEach(n => classSet.delete(n)); },
      contains(name) { return classSet.has(name); },
      toggle(name, force) {
        const next = force === undefined ? !classSet.has(name) : Boolean(force);
        if (next) classSet.add(name);
        else classSet.delete(name);
        return next;
      }
    },
    setAttribute(name, value) {
      attrMap.set(name, String(value));
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        dataset[camel] = String(value);
      }
    },
    getAttribute(name) {
      if (attrMap.has(name)) return attrMap.get(name);
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        if (Object.prototype.hasOwnProperty.call(dataset, camel)) return dataset[camel];
      }
      return null;
    },
    removeAttribute(name) { attrMap.delete(name); },
    append(...nodes) { nodes.forEach(n => el.appendChild(n)); },
    appendChild(child) {
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
    remove() {
      if (el.parentElement) {
        el.parentElement.children = el.parentElement.children.filter(c => c !== el);
        el.parentElement = null;
      }
    },
    querySelector(selector) {
      for (const child of el.children) {
        if (child.matches(selector)) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
      if (classSet.has('mobile-fullscreen-chrome') || classSet.has('mobile-fullscreen-level')) {
        return createFakeElement('div', { classes: [selector.replace(/^\./, '')] });
      }
      return null;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 400, bottom: 225, width: 400, height: 225 };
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
          if (part.startsWith('#')) return el.id === part.slice(1);
          if (part.startsWith('.')) return classSet.has(part.slice(1));
          const attrMatch = /^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/.exec(part);
          if (attrMatch) {
            const [, attrName, attrVal] = attrMatch;
            if (attrMap.get(attrName) === attrVal) return true;
            if (attrName.startsWith('data-')) {
              const camel = attrName.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
              return dataset[camel] === attrVal;
            }
            return false;
          }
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
    addEventListener(type, handler, opts = false) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const key = `${type}:${capture}`;
      if (!listeners.has(key)) listeners.set(key, []);
      listeners.get(key).push(handler);
      if (!el._listenerMeta) el._listenerMeta = [];
      el._listenerMeta.push({ type, handler, opts });
    },
    removeEventListener(type, handler, opts = false) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const key = `${type}:${capture}`;
      const list = listeners.get(key);
      if (!list) return;
      const idx = list.indexOf(handler);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatch(type, event = {}, docNode = null) {
      const chain = [];
      let cur = el;
      while (cur) {
        chain.unshift(cur);
        cur = cur.parentElement;
      }
      if (docNode && chain[0] !== docNode) chain.unshift(docNode);
      let stopped = false;
      let stoppedImmediate = false;
      let defaultPrevented = false;
      const evt = {
        type,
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
        const list = [...(node._listeners?.get?.(`${type}:true`) || [])];
        for (const fn of list) {
          fn(evt);
          if (stoppedImmediate) return evt;
        }
        if (stopped) return evt;
      }
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        const node = chain[i];
        const list = [...(node._listeners?.get?.(`${type}:false`) || [])];
        for (const fn of list) {
          fn(evt);
          if (stoppedImmediate) return evt;
        }
        if (stopped) return evt;
      }
      return evt;
    },
    _listeners: listeners
  };
  return el;
}

test('V01: mobile fullscreen hides .art-controls, .art-bottom and .art-state with !important and separates cursor rule', async () => {
  const css = await read('css/player.css');
  assert.match(
    css,
    /\.art-video-player\.mobile-fullscreen-interaction \.art-controls,\n\.art-video-player\.mobile-fullscreen-interaction \.art-bottom,\n\.art-video-player\.mobile-fullscreen-interaction \.art-state\s*\{\s*display:\s*none\s*!important;\s*\}/
  );
  assert.match(css, /\.art-video-player\.art-mask-show \.art-state\s*\{\s*cursor:\s*pointer;\s*\}/);
  assert.doesNotMatch(
    css,
    /\.art-video-player\.mobile-fullscreen-interaction \.art-bottom,\s*\n\s*\.art-video-player\.art-mask-show \.art-state/
  );
});

test('V02: non-WebKit playEpisode avoids art.switch, uses monotonic token, preserves resume/rate, and drops stale HLS callbacks', async () => {
  const playerSrc = await read('js/player.js');
  const playEpisodeSrc = extractFunction(playerSrc, 'playEpisode');
  const switchEpisodeSrc = extractFunction(playerSrc, 'switchEpisodeSource');
  const loadM3u8Src = extractFunction(playerSrc, 'loadM3u8IntoVideo');
  const runPauseSrc = extractFunction(playerSrc, 'runProgrammaticPause');
  const armTimerSrc = extractFunction(playerSrc, 'armLoadingHintTimer');
  const destroyHlsSrc = extractFunction(playerSrc, 'destroyCurrentHls');

  assert.doesNotMatch(playEpisodeSrc, /art\.switch\s*=/);
  assert.doesNotMatch(switchEpisodeSrc, /art\.switch\s*=/);
  assert.doesNotMatch(playEpisodeSrc, /tryStartPlayback\s*\(/);

  const createdHls = [];
  let switchSetterCalled = false;
  let playCalls = 0;
  let restoreCalls = 0;
  let rateApplies = 0;
  let qualityUpdates = 0;
  let revokeCalls = [];
  let removedNativeCast = 0;
  let loadCalls = 0;
  const videoListeners = new Map();
  const loadingEl = { style: { display: 'none' }, innerHTML: '' };
  const errorEl = { style: { display: 'none' } };
  const nativeCastEl = { remove() { removedNativeCast += 1; } };
  const videoEl = {
    src: 'blob:https://tv.example/old-blob',
    currentSrc: 'blob:https://tv.example/old-blob',
    currentTime: 120,
    paused: false,
    play() { playCalls += 1; return Promise.resolve(); },
    pause() { videoEl.paused = true; },
    removeAttribute(name) { if (name === 'src') videoEl.src = ''; },
    load() { loadCalls += 1; },
    querySelector(sel) { return sel === 'source[data-native-cast]' ? nativeCastEl : null; },
    addEventListener(ev, fn) {
      if (!videoListeners.has(ev)) videoListeners.set(ev, []);
      videoListeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const list = videoListeners.get(ev);
      if (list) videoListeners.set(ev, list.filter(x => x !== fn));
    }
  };

  class FakeHls {
    static isSupported() { return true; }
    static Events = {
      MANIFEST_PARSED: 'manifestParsed',
      ERROR: 'error',
      FRAG_LOADED: 'fragLoaded',
      LEVEL_LOADED: 'levelLoaded',
      LEVEL_SWITCHED: 'levelSwitched',
      BUFFER_CODECS: 'bufferCodecs'
    };
    static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' };
    constructor() {
      this.handlers = new Map();
      this.destroyed = false;
      createdHls.push(this);
    }
    on(ev, fn) {
      if (!this.handlers.has(ev)) this.handlers.set(ev, []);
      this.handlers.get(ev).push(fn);
    }
    emit(ev, data) {
      for (const fn of this.handlers.get(ev) || []) fn(ev, data);
    }
    loadSource(url) { this.url = url; }
    attachMedia(v) { this.media = v; }
    destroy() { this.destroyed = true; }
  }

  const artMock = {
    type: 'm3u8',
    option: { url: 'https://cdn.example/ep1.m3u8' },
    notice: { show: '' },
    loading: { show: false },
    video: videoEl,
    pause() { videoEl.pause(); },
    set switch(_v) { switchSetterCalled = true; }
  };

  const sandbox = {
    URL: class MockURL extends URL {
      static revokeObjectURL(u) { revokeCalls.push(u); }
    },
    isWebkit: false,
    art: artMock,
    Hls: FakeHls,
    currentHls: null,
    statsTracker: null,
    hlsVideoListenersCleanup: null,
    hlsNetworkRetryTimer: null,
    playbackRecoveryTimer: null,
    playbackRecovery: null,
    loadingHintTimer: null,
    progressSaveInterval: null,
    saveHistoryTimer: null,
    playNextTimer: null,
    episodeSwitchToken: 0,
    initialAutoplayAttempted: false,
    userPaused: false,
    programmaticPauseDepth: 0,
    ignoreNextPauseEvent: false,
    currentEpisodes: [
      'https://cdn.example/ep1.m3u8',
      'https://cdn.example/ep2.m3u8',
      'https://cdn.example/ep3.m3u8',
      'https://cdn.example/ep4.mp4'
    ],
    currentEpisodeNames: ['第1集', '第2集', '第3集', '第4集'],
    currentEpisodeIndex: 0,
    currentVideoUrl: 'https://cdn.example/ep1.m3u8',
    videoHasEnded: false,
    playbackRestoreApplied: true,
    preferredRateApplied: true,
    autoplayMutedNoticeCleanup: null,
    autoplayMutedNoticeShown: false,
    nextEpisodeCard: { reset() {} },
    playbackNotice: { hide() {} },
    danmakuState: { result: null },
    buildHlsConfig: () => ({}),
    isM3u8StreamUrl: u => u.endsWith('.m3u8'),
    resetDanmakuState() {},
    resetEpisodePlaybackState() {},
    clearPlaybackTimers() {},
    destroyProgressPreview() {},
    prepareVideoForNativeCast() {},
    updateHlsQualityControl() { qualityUpdates += 1; },
    applyPreferredPlaybackRate() { rateApplies += 1; },
    restorePlaybackPosition() { restoreCalls += 1; videoEl.currentTime = 42; },
    tryStartPlayback() { playCalls += 1; return Promise.resolve(true); },
    updateEpisodeInfo() {},
    updateButtonStates() {},
    renderEpisodes() {},
    saveToHistory() {},
    saveCurrentProgress() {},
    showError() {},
    classifyPlaybackError: e => e,
    isSameOriginAuthUrl: () => false,
    showDanmaku() {},
    window: {
      location: { href: 'https://tv.example/player.html?url=https%3A%2F%2Fcdn.example%2Fep1.m3u8&index=0' },
      history: { replaceState() {} },
      QuickPlay: { stop() {} },
      LibreTVCast: { active: false },
      PlayerStats: { createTracker: () => null, fragmentStats: () => ({}) },
      PlayerEnhancements: { createPlaybackRecovery: () => ({ next: () => ({ action: 'giveUp' }), progress() {}, reset() {} }) }
    },
    document: {
      getElementById: id => (id === 'player-loading' ? loadingEl : id === 'error' ? errorEl : null)
    },
    setPlayerLoading: (visible, msg) => {
      loadingEl.style.display = visible ? 'flex' : 'none';
      if (visible && typeof msg === 'string') loadingEl.innerHTML = `<div>${msg}</div>`;
    },
    setTimeout: () => 1,
    clearTimeout() {}
  };
  vm.createContext(sandbox);
  vm.runInContext([runPauseSrc, armTimerSrc, destroyHlsSrc, loadM3u8Src, switchEpisodeSrc, playEpisodeSrc].join('\n\n'), sandbox);

  // Rapid switch ep1 -> ep2 -> ep3
  sandbox.playEpisode(1);
  assert.equal(switchSetterCalled, false);
  assert.equal(sandbox.ignoreNextPauseEvent, true, 'programmatic pause must flag pending pause event');
  assert.equal(createdHls.length, 1);
  const hls2 = createdHls[0];
  assert.equal(hls2.url, 'https://cdn.example/ep2.m3u8');
  assert.equal(removedNativeCast, 1);
  assert.deepEqual(revokeCalls, ['blob:https://tv.example/old-blob']);

  sandbox.playEpisode(2);
  assert.equal(hls2.destroyed, true, 'previous HLS instance must be destroyed on rapid switch');
  assert.equal(createdHls.length, 2);
  const hls3 = createdHls[1];
  assert.equal(hls3.url, 'https://cdn.example/ep3.m3u8');
  assert.equal(sandbox.episodeSwitchToken, 2);
  assert.equal(playCalls, 0, 'playEpisode must not race tryStartPlayback synchronously');

  // Stale MANIFEST_PARSED & LEVEL_LOADED from hls2 must be ignored completely
  const qualityBefore = qualityUpdates;
  hls2.emit(FakeHls.Events.MANIFEST_PARSED);
  hls2.emit(FakeHls.Events.LEVEL_LOADED);
  assert.equal(playCalls, 0, 'stale HLS manifest event must not start playback');
  assert.equal(qualityUpdates, qualityBefore, 'stale HLS level event must not update quality menu');

  // Active hls3 MANIFEST_PARSED triggers autoplay once
  hls3.emit(FakeHls.Events.MANIFEST_PARSED);
  assert.equal(playCalls, 1);
  assert.equal(sandbox.initialAutoplayAttempted, true);

  // Switch to MP4 clears HLS and loads directly without art.switch
  sandbox.playEpisode(3);
  assert.equal(hls3.destroyed, true);
  assert.equal(sandbox.currentHls, null);
  assert.equal(artMock.type, 'auto');
  assert.equal(artMock.option.url, 'https://cdn.example/ep4.mp4');
  assert.equal(videoEl.src, 'https://cdn.example/ep4.mp4');
  assert.equal(switchSetterCalled, false);
  assert.ok(loadCalls >= 3);
  assert.equal(sandbox.episodeSwitchToken, 3);
  // Restore simulation confirms nothing resets currentTime back to 0
  sandbox.restorePlaybackPosition();
  sandbox.applyPreferredPlaybackRate();
  assert.equal(videoEl.currentTime, 42);
  assert.equal(restoreCalls, 1);
  assert.equal(rateApplies, 1);
});

test('V03: #modal and .player-interrupted-notice carry data-video-interactive, #passwordModal is z-[10010], and shared selector excludes clicks/touchmoves', async () => {
  const [html, css, enhSrc, playerSrc, mobileSrc] = await Promise.all([
    read('player.html'),
    read('css/player.css'),
    read('js/player-enhancements.js'),
    read('js/player.js'),
    read('js/mobile-fullscreen.js')
  ]);

  assert.match(html, /<div id="modal"[^>]*data-video-interactive="true"/);
  assert.match(html, /<div id="passwordModal"[^>]*z-\[10010\]/);
  assert.match(css, /#passwordModal\s*\{\s*z-index:\s*10010;\s*\}/);

  // Build real fake DOM hierarchy for surface capture + mobile fullscreen touch layer
  const playerEl = createFakeElement('div', { classes: ['art-video-player', 'mobile-fullscreen-interaction'] });
  const videoEl = createFakeElement('video', { classes: ['art-video'] });
  videoEl.paused = false;
  videoEl.duration = 100;
  videoEl.currentTime = 10;
  videoEl.volume = 0.8;
  playerEl.appendChild(videoEl);

  const modalEl = createFakeElement('div', { id: 'modal', classes: ['player-fullscreen-modal'], attrs: { 'data-video-interactive': 'true' } });
  const modalRow = createFakeElement('div', { classes: ['resource-switch-row'] });
  modalEl.appendChild(modalRow);
  playerEl.appendChild(modalEl);

  const fsHeader = createFakeElement('div', { classes: ['mobile-fullscreen-header'] });
  const fsTitle = createFakeElement('span', { classes: ['mobile-fullscreen-title'] });
  fsHeader.appendChild(fsTitle);
  playerEl.appendChild(fsHeader);

  const fsFooter = createFakeElement('div', { classes: ['mobile-fullscreen-footer'] });
  const fsTime = createFakeElement('span', { classes: ['mobile-fullscreen-time'] });
  fsFooter.appendChild(fsTime);
  playerEl.appendChild(fsFooter);

  const snippet = [
    extractConstStatement(playerSrc, 'LONG_PRESS_EXCLUDED_SELECTOR'),
    extractConstStatement(playerSrc, 'PLAYER_SURFACE_INTERACTIVE_SELECTOR'),
    extractFunction(playerSrc, 'shouldIgnorePlayerSurfaceToggle'),
    extractFunction(playerSrc, 'togglePlaybackFromSurface'),
    extractFunction(playerSrc, 'setupPlayerSurfaceToggle')
  ].join('\n\n');

  let toggleCount = 0;
  const sandbox = {
    console,
    window: {},
    document: {
      title: 'Test',
      fullscreenEnabled: true,
      getElementById: () => playerEl,
      createElement: tag => createFakeElement(tag)
    },
    art: {
      template: { $player: playerEl },
      video: videoEl,
      controls: { show: true },
      setting: { show: false },
      fullscreenWeb: true,
      isRotate: false,
      toggle() { toggleCount += 1; }
    },
    playerSurfaceCleanup: null,
    mobileFullscreenInteraction: null,
    isMobilePlaybackDevice: () => true,
    showShortcutHint() {},
    setTimeout: () => 1,
    clearTimeout() {},
    performance: { now: () => 100 }
  };
  vm.createContext(sandbox);
  vm.runInContext(enhSrc, sandbox);
  vm.runInContext(mobileSrc, sandbox);
  vm.runInContext(snippet, sandbox);

  const sharedSelector = sandbox.window.PlayerEnhancements.PLAYER_INTERACTIVE_EXCLUDED_SELECTOR;
  for (const part of ['#modal', '.player-fullscreen-modal', '.mobile-fullscreen-header', '.mobile-fullscreen-footer', '.player-interrupted-notice', '[data-video-interactive="true"]']) {
    assert.ok(sharedSelector.includes(part), `shared selector must include ${part}`);
  }

  const noticeApi = sandbox.window.PlayerEnhancements.createPlaybackNotice(playerEl);
  const noticeEl = playerEl.querySelector('.player-interrupted-notice');
  assert.equal(noticeEl.getAttribute('data-video-interactive'), 'true');
  assert.ok(noticeApi);

  const longPressSel = vm.runInContext('LONG_PRESS_EXCLUDED_SELECTOR', sandbox);
  for (const part of ['#modal', '.player-fullscreen-modal', '.mobile-fullscreen-header', '.mobile-fullscreen-footer', '.player-interrupted-notice', '[data-video-interactive="true"]']) {
    assert.ok(longPressSel.includes(part), `LONG_PRESS_EXCLUDED_SELECTOR must include ${part}`);
  }

  const mobileControls = sandbox.window.createMobileFullscreenControls(playerEl, sandbox.art, {
    title: () => 'Test',
    isFullscreen: () => true,
    isTouchDevice: () => true
  });
  sandbox.mobileFullscreenInteraction = mobileControls;
  mobileControls.sync();
  sandbox.setupPlayerSurfaceToggle();

  // Clicking inside #modal, header, footer, or interrupted notice must NOT be consumed by surface toggle
  for (const target of [modalRow, fsTitle, fsTime, noticeEl]) {
    assert.equal(sandbox.shouldIgnorePlayerSurfaceToggle({ target }), true);
    const clickEvt = target.dispatch('click', { pointerType: 'touch', detail: 1 });
    assert.equal(clickEvt.defaultPrevented, false);
    assert.equal(clickEvt.immediatePropagationStopped, false);
    // .player-interrupted-notice itself calls stopPropagation() in its own bubble listener; others bubble cleanly
    if (target !== noticeEl) {
      assert.equal(clickEvt.propagationStopped, false);
    }
    assert.equal(toggleCount, 0);

    // Touch dragging inside #modal / header / footer / notice must NOT be hijacked by mobile fullscreen gesture
    target.dispatch('touchstart', { touches: [{ clientX: 50, clientY: 180 }] });
    const moveEvt = target.dispatch('touchmove', { touches: [{ clientX: 50, clientY: 40 }] });
    assert.equal(moveEvt.defaultPrevented, false, `touchmove inside ${target.tagName} must remain scrollable`);
    assert.equal(moveEvt.propagationStopped, false);
    target.dispatch('touchend', { touches: [] });
  }

  // Video surface touch drag IS still handled by mobile fullscreen gesture
  videoEl.dispatch('touchstart', { touches: [{ clientX: 50, clientY: 180 }] });
  const videoMove = videoEl.dispatch('touchmove', { touches: [{ clientX: 50, clientY: 40 }] });
  assert.equal(videoMove.defaultPrevented, true);
  assert.equal(videoMove.propagationStopped, true);
  videoEl.dispatch('touchend', { touches: [] });
  mobileControls.destroy();
});

test('V04: canplay honors initialAutoplayAttempted/userPaused and restoreSound avoids M double-toggle and header unmute', async () => {
  const playerSrc = await read('js/player.js');
  // Verify initPlayer wires userPaused/initialAutoplayAttempted guards around play/pause/loadedmetadata/canplay
  assert.match(playerSrc, /art\.on\('video:canplay',\s*function\(\)\s*\{\s*restorePlaybackPosition\(\);\s*if \(!initialAutoplayAttempted && !userPaused\)/);
  assert.match(playerSrc, /art\.on\('video:loadedmetadata'[\s\S]*?if \(!initialAutoplayAttempted && !userPaused\)/);
  assert.match(playerSrc, /if \(currentHls !== hls \|\| switchToken !== episodeSwitchToken\) return;\s*updateHlsQualityControl\(\);\s*if \(!initialAutoplayAttempted && !userPaused\)/);

  // Simulate showAutoplayMutedNotice + handleKeyboardShortcuts interaction
  const docEl = createFakeElement('document');
  const headerEl = createFakeElement('header', { classes: ['lt-player-topbar'] });
  const backBtn = createFakeElement('a', { id: 'goBack', classes: ['lt-player-back'] });
  const searchInput = createFakeElement('input', { id: 'playerSearchInput' });
  const modalEl = createFakeElement('div', { id: 'modal' });
  const footerEl = createFakeElement('footer');
  const playerEl = createFakeElement('div', { id: 'player', classes: ['art-video-player'] });
  const videoEl = createFakeElement('video');
  videoEl.muted = true;
  videoEl.paused = false;

  headerEl.appendChild(backBtn);
  headerEl.appendChild(searchInput);
  playerEl.appendChild(videoEl);
  docEl.appendChild(headerEl);
  docEl.appendChild(playerEl);
  docEl.appendChild(modalEl);
  docEl.appendChild(footerEl);

  const enhSrc = await read('js/player-enhancements.js');
  const noticeFn = extractFunction(playerSrc, 'showAutoplayMutedNotice');
  const keyHandlerFn = extractFunction(playerSrc, 'handleKeyboardShortcuts');
  const typingFn = extractFunction(playerSrc, 'isTypingTarget');

  function makeMutedContext() {
    videoEl.muted = true;
    const hints = [];
    const sandbox = {
      console,
      window: {},
      art: {
        template: { $player: playerEl },
        video: videoEl,
        get muted() { return videoEl.muted; },
        set muted(v) { videoEl.muted = v; },
        notice: { show: '' }
      },
      autoplayMutedNoticeShown: false,
      autoplayMutedNoticeCleanup: null,
      shortcutHelp: null,
      episodeDrawer: null,
      showShortcutHint: (msg, dir) => hints.push({ msg, dir }),
      document: {
        addEventListener: (...args) => docEl.addEventListener(...args),
        removeEventListener: (...args) => docEl.removeEventListener(...args),
        createElement: tag => createFakeElement(tag),
        getElementById: id => (id === 'player' ? playerEl : null)
      }
    };
    vm.createContext(sandbox);
    vm.runInContext(enhSrc, sandbox);
    vm.runInContext([typingFn, noticeFn, keyHandlerFn].join('\n\n'), sandbox);
    docEl.addEventListener('keydown', sandbox.handleKeyboardShortcuts, false);
    sandbox.showAutoplayMutedNotice();
    return {
      sandbox,
      hints,
      cleanup() {
        sandbox.autoplayMutedNoticeCleanup?.();
        docEl.removeEventListener('keydown', sandbox.handleKeyboardShortcuts, false);
      }
    };
  }

  // 1) Pressing M must unmute ONCE and NOT bubble into handleKeyboardShortcuts to re-mute
  const mCase = makeMutedContext();
  const mEvt = playerEl.dispatch('keydown', { key: 'm' }, docEl);
  assert.equal(videoEl.muted, false);
  assert.equal(mEvt.propagationStopped, true);
  assert.equal(mEvt.defaultPrevented, true);
  assert.equal(mCase.hints.length, 1);
  assert.equal(mCase.hints[0].msg, '已取消静音');
  mCase.cleanup();

  // 2) Clicking #goBack, search input, #modal, or footer must NOT unmute
  const navCase = makeMutedContext();
  for (const target of [backBtn, searchInput, modalEl, footerEl]) {
    target.dispatch('click', {}, docEl);
    assert.equal(videoEl.muted, true, `clicking ${target.id || target.tagName} must not unmute`);
  }
  // Clicking .autoplay-unmute button unmutes and stops propagation
  const unmuteBtn = playerEl.querySelector('.autoplay-unmute');
  assert.ok(unmuteBtn);
  const btnEvt = unmuteBtn.dispatch('click', {}, docEl);
  assert.equal(videoEl.muted, false);
  assert.equal(btnEvt.propagationStopped, true);
  assert.equal(btnEvt.defaultPrevented, true);
  navCase.cleanup();

  // 3) Pressing Escape or typing inside input must NOT unmute
  const escCase = makeMutedContext();
    playerEl.dispatch('keydown', { key: 'Escape' }, docEl);
  assert.equal(videoEl.muted, true);
  searchInput.dispatch('keydown', { key: 'a' }, docEl);
  assert.equal(videoEl.muted, true);
  escCase.cleanup();

  // 4) Runtime state machine check: user pause -> scrub/canplay does NOT resume; programmatic pause does NOT set userPaused
  const initSrc = extractFunction(playerSrc, 'initPlayer');
  const runPauseSrc = extractFunction(playerSrc, 'runProgrammaticPause');
  const videoEvents = new Map();
  const artEvents = new Map();
  const fakeVideo = {
    paused: true,
    currentTime: 0,
    duration: 100,
    readyState: 1,
    volume: 0.8,
    muted: false,
    addEventListener(ev, fn) {
      if (!videoEvents.has(ev)) videoEvents.set(ev, []);
      videoEvents.get(ev).push(fn);
    },
    removeEventListener() {}
  };
  let startPlayCalls = 0;
  function FakeArtplayer() {
    this.video = fakeVideo;
    this.template = { $player: createFakeElement('div', { classes: ['art-video-player'] }) };
    this.controls = { show: false };
    this.setting = { show: false, update() {} };
    this.contextmenu = { update() {} };
    this.on = (ev, fn) => {
      if (!artEvents.has(ev)) artEvents.set(ev, []);
      artEvents.get(ev).push(fn);
    };
  }
  FakeArtplayer.CONTROL_HIDE_TIME = 3000;
  const smSandbox = {
    console,
    navigator: { language: 'zh-CN', userAgent: 'Chrome/130' },
    document: {
      getElementById: () => ({ style: { display: '' } }),
      addEventListener() {},
      removeEventListener() {}
    },
    window: {
      QuickPlay: { attach() {} },
      createMobileFullscreenControls: () => ({ sync() {}, destroy() {} }),
      PlayerEnhancements: { readStoredRate: () => 1, storeRate() {} }
    },
    Artplayer: FakeArtplayer,
    art: null,
    episodeSwitchToken: 0,
    initialAutoplayAttempted: false,
    userPaused: false,
    programmaticPauseDepth: 0,
    ignoreNextPauseEvent: false,
    videoHasEnded: false,
    playbackRestoreApplied: false,
    autoplayMutedNoticeCleanup: null,
    autoplayMutedNoticeShown: false,
    preferredRateApplied: false,
    loadingHintTimer: null,
    saveHistoryTimer: null,
    skipState: { ready: false },
    currentVideoTitle: 'Test',
    currentEpisodes: ['https://cdn.example/1.mp4'],
    buildHlsConfig: () => ({}),
    isM3u8StreamUrl: () => false,
    buildVideoControls: () => [],
    isMobilePlaybackDevice: () => false,
    destroyProgressPreview() {},
    resetEpisodePlaybackState() {},
    clearPlaybackTimers() {},
    destroyCurrentHls() {},
    setupNativeFullscreenHandoff() {},
    setupAppScreenWake() {},
    setupWebFullscreenSetting() {},
    setupWebFullscreenRotation() {},
    setupPlayerOverlays() {},
    handlePlaybackProgress() {},
    saveCurrentProgress() {},
    updateRateControl() {},
    setupPlayerTopActions() {},
    setupPlayerSurfaceToggle() {},
    setupPlayerControlDensity() {},
    updateHlsQualityControl() {},
    setupProgressPreview() {},
    maybeLockLandscapeOrientation() {},
    unlockLandscapeOrientation() {},
    restoreModalHome() {},
    loadDanmakuForCurrentEpisode() {},
    applyPreferredPlaybackRate() {},
    isPlayerFullscreenActive: () => false,
    restorePlaybackPosition() {},
    tryStartPlayback() { startPlayCalls += 1; return Promise.resolve(true); },
    setPlayerLoading() {},
    saveToHistory() {},
    startProgressSaveInterval() {},
    setupLongPressSpeedControl() {},
    armLoadingHintTimer() {},
    toggleEpisodeDrawer() {},
    enterNativeVideoFullscreen() {},
    setTimeout: () => 1,
    clearTimeout() {}
  };
  vm.createContext(smSandbox);
  vm.runInContext([runPauseSrc, initSrc].join('\n\n'), smSandbox);
  smSandbox.initPlayer('https://cdn.example/1.mp4');
  // Initial loadedmetadata triggers autoplay once
  for (const fn of artEvents.get('video:loadedmetadata') || []) fn();
  assert.equal(startPlayCalls, 1);
  assert.equal(smSandbox.initialAutoplayAttempted, true);
  // Subsequent canplay (e.g. buffering recovery) does NOT call tryStartPlayback again
  for (const fn of artEvents.get('video:canplay') || []) fn();
  assert.equal(startPlayCalls, 1);
  // User plays, then pauses, then scrubs triggering canplay -> stays paused, no autoplay
  fakeVideo.paused = false;
  for (const fn of videoEvents.get('play') || []) fn();
  assert.equal(smSandbox.userPaused, false);
  fakeVideo.paused = true;
  fakeVideo.currentTime = 20;
  for (const fn of videoEvents.get('pause') || []) fn();
  assert.equal(smSandbox.userPaused, true);
  for (const fn of artEvents.get('video:canplay') || []) fn();
  assert.equal(startPlayCalls, 1);
  // Programmatic pause (queued async pause event) must NOT mark userPaused
  smSandbox.userPaused = false;
  fakeVideo.paused = false;
  smSandbox.runProgrammaticPause(() => { fakeVideo.paused = true; }, fakeVideo);
  for (const fn of videoEvents.get('pause') || []) fn();
  assert.equal(smSandbox.userPaused, false);
});

test('V05: Artplayer disables built-in gesture and long-press drops async preventDefault in favor of CSS callout suppression', async () => {
  const [playerSrc, css] = await Promise.all([read('js/player.js'), read('css/player.css')]);
  const initStart = playerSrc.indexOf('art = new Artplayer({');
  const initEnd = playerSrc.indexOf('customType:', initStart);
  assert.ok(initStart > 0 && initEnd > initStart);
  const artOpts = playerSrc.slice(initStart, initEnd);
  assert.match(artOpts, /\bgesture:\s*false\b/);

  const longPressSrc = extractFunction(playerSrc, 'setupLongPressSpeedControl');
  const timeoutStart = longPressSrc.indexOf('longPressTimer = setTimeout');
  const timeoutEnd = longPressSrc.indexOf('}, 500);', timeoutStart);
  assert.ok(timeoutStart > 0 && timeoutEnd > timeoutStart);
  const timeoutBody = longPressSrc.slice(timeoutStart, timeoutEnd);
  assert.doesNotMatch(timeoutBody, /preventDefault\s*\(/);
  assert.match(longPressSrc, /\},\s*\{\s*passive:\s*true\s*\}\);/);

  assert.match(css, /\.art-video-player\s*\{[^}]*-webkit-touch-callout:\s*none;[^}]*user-select:\s*none;/s);
  assert.match(css, /\.art-video-player #modal,\s*\.art-video-player input,\s*\.art-video-player textarea\s*\{[^}]*user-select:\s*text;/s);
});

test('V02+V04: switching a playing HLS episode pauses before destroyCurrentHls so detachMedia pause never blocks autoplay', async () => {
  const playerSrc = await read('js/player.js');
  const initSrc = extractFunction(playerSrc, 'initPlayer');
  const runPauseSrc = extractFunction(playerSrc, 'runProgrammaticPause');
  const armTimerSrc = extractFunction(playerSrc, 'armLoadingHintTimer');
  const destroyHlsSrc = extractFunction(playerSrc, 'destroyCurrentHls');
  const loadM3u8Src = extractFunction(playerSrc, 'loadM3u8IntoVideo');
  const switchEpisodeSrc = extractFunction(playerSrc, 'switchEpisodeSource');
  const playEpisodeSrc = extractFunction(playerSrc, 'playEpisode');

  const events = [];
  const videoEvents = new Map();
  const artEvents = new Map();
  const createdHls = [];
  let startPlayCalls = 0;

  const fakeVideo = {
    src: 'blob:https://tv.example/ep1',
    currentSrc: 'blob:https://tv.example/ep1',
    currentTime: 45,
    duration: 120,
    readyState: 4,
    volume: 0.8,
    muted: false,
    paused: false,
    play() { startPlayCalls += 1; fakeVideo.paused = false; return Promise.resolve(); },
    pause() { events.push('video.pause'); fakeVideo.paused = true; },
    removeAttribute(name) { if (name === 'src') fakeVideo.src = ''; },
    load() { events.push('video.load'); },
    querySelector() { return null; },
    addEventListener(ev, fn) {
      if (!videoEvents.has(ev)) videoEvents.set(ev, []);
      videoEvents.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const list = videoEvents.get(ev);
      if (list) videoEvents.set(ev, list.filter(x => x !== fn));
    }
  };
  const emitVideoPause = () => {
    for (const fn of videoEvents.get('pause') || []) fn();
  };

  class FakeHls {
    static isSupported() { return true; }
    static Events = {
      MANIFEST_PARSED: 'manifestParsed',
      ERROR: 'error',
      FRAG_LOADED: 'fragLoaded',
      LEVEL_LOADED: 'levelLoaded',
      LEVEL_SWITCHED: 'levelSwitched',
      BUFFER_CODECS: 'bufferCodecs'
    };
    static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' };
    constructor() {
      this.handlers = new Map();
      this.destroyed = false;
      createdHls.push(this);
    }
    on(ev, fn) {
      if (!this.handlers.has(ev)) this.handlers.set(ev, []);
      this.handlers.get(ev).push(fn);
    }
    emit(ev, data) {
      for (const fn of this.handlers.get(ev) || []) fn(ev, data);
    }
    loadSource(url) { this.url = url; }
    attachMedia(v) { this.media = v; }
    destroy() {
      events.push('hls.destroy');
      this.destroyed = true;
      // Simulate hls.js detachMedia() setting paused=true and firing pause during destroy
      fakeVideo.paused = true;
      fakeVideo.src = '';
      fakeVideo.load();
      emitVideoPause();
    }
  }

  function FakeArtplayer(opts) {
    this.video = fakeVideo;
    this.type = opts.type;
    this.option = { url: opts.url };
    this.notice = { show: '' };
    this.loading = { show: false };
    this.template = { $player: createFakeElement('div', { classes: ['art-video-player'] }) };
    this.controls = { show: false };
    this.setting = { show: false, update() {} };
    this.contextmenu = { update() {} };
    this.pause = () => { events.push('art.pause'); fakeVideo.paused = true; };
    this.on = (ev, fn) => {
      if (!artEvents.has(ev)) artEvents.set(ev, []);
      artEvents.get(ev).push(fn);
    };
    opts.customType?.m3u8?.(fakeVideo, opts.url);
  }
  FakeArtplayer.CONTROL_HIDE_TIME = 3000;

  const loadingEl = { style: { display: 'none' }, innerHTML: '' };
  const errorEl = { style: { display: 'none' } };
  const sandbox = {
    console,
    URL: class MockURL extends URL {
      static revokeObjectURL() {}
    },
    navigator: { language: 'zh-CN', userAgent: 'Chrome/130' },
    document: {
      getElementById: id => (id === 'player-loading' ? loadingEl : id === 'error' ? errorEl : null),
      addEventListener() {},
      removeEventListener() {}
    },
    setPlayerLoading: (visible, msg) => {
      loadingEl.style.display = visible ? 'flex' : 'none';
      if (visible && typeof msg === 'string') loadingEl.innerHTML = `<div>${msg}</div>`;
    },
    window: {
      location: { href: 'https://tv.example/player.html?url=https%3A%2F%2Fcdn.example%2Fep1.m3u8&index=0' },
      history: { replaceState() {} },
      QuickPlay: { attach() {}, stop() {} },
      LibreTVCast: { active: false },
      createMobileFullscreenControls: () => ({ sync() {}, destroy() {} }),
      PlayerStats: { createTracker: () => null, fragmentStats: () => ({}) },
      PlayerEnhancements: {
        readStoredRate: () => 1,
        storeRate() {},
        createPlaybackRecovery: () => ({ next: () => ({ action: 'giveUp' }), progress() {}, reset() {} })
      }
    },
    Artplayer: FakeArtplayer,
    Hls: FakeHls,
    art: null,
    isWebkit: false,
    currentHls: null,
    statsTracker: null,
    hlsVideoListenersCleanup: null,
    hlsNetworkRetryTimer: null,
    playbackRecoveryTimer: null,
    playbackRecovery: null,
    episodeSwitchToken: 0,
    initialAutoplayAttempted: false,
    userPaused: false,
    programmaticPauseDepth: 0,
    ignoreNextPauseEvent: false,
    videoHasEnded: false,
    playbackRestoreApplied: false,
    autoplayMutedNoticeCleanup: null,
    autoplayMutedNoticeShown: false,
    preferredRateApplied: false,
    progressSaveInterval: null,
    loadingHintTimer: null,
    saveHistoryTimer: null,
    playNextTimer: null,
    nextEpisodeCard: { reset() {} },
    playbackNotice: { hide() {} },
    danmakuState: { result: null },
    skipState: { ready: false },
    currentVideoTitle: 'Test',
    currentEpisodes: ['https://cdn.example/ep1.m3u8', 'https://cdn.example/ep2.m3u8'],
    currentEpisodeNames: ['第1集', '第2集'],
    currentEpisodeIndex: 0,
    currentVideoUrl: 'https://cdn.example/ep1.m3u8',
    buildHlsConfig: () => ({}),
    isM3u8StreamUrl: u => u.endsWith('.m3u8'),
    buildVideoControls: () => [],
    isMobilePlaybackDevice: () => false,
    destroyProgressPreview() {},
    resetDanmakuState() {},
    resetEpisodePlaybackState() {},
    clearPlaybackTimers() {},
    prepareVideoForNativeCast() {},
    setupNativeFullscreenHandoff() {},
    setupAppScreenWake() {},
    setupWebFullscreenSetting() {},
    setupWebFullscreenRotation() {},
    setupPlayerOverlays() {},
    handlePlaybackProgress() {},
    saveCurrentProgress() {},
    updateRateControl() {},
    setupPlayerTopActions() {},
    setupPlayerSurfaceToggle() {},
    setupPlayerControlDensity() {},
    updateHlsQualityControl() {},
    setupProgressPreview() {},
    maybeLockLandscapeOrientation() {},
    unlockLandscapeOrientation() {},
    restoreModalHome() {},
    loadDanmakuForCurrentEpisode() {},
    applyPreferredPlaybackRate() {},
    isPlayerFullscreenActive: () => false,
    restorePlaybackPosition() {},
    tryStartPlayback() { startPlayCalls += 1; return Promise.resolve(true); },
    updateEpisodeInfo() {},
    updateButtonStates() {},
    renderEpisodes() {},
    saveToHistory() {},
    startProgressSaveInterval() {},
    setupLongPressSpeedControl() {},
    toggleEpisodeDrawer() {},
    enterNativeVideoFullscreen() {},
    showError() {},
    classifyPlaybackError: e => e,
    isSameOriginAuthUrl: () => false,
    showDanmaku() {},
    setTimeout: () => 1,
    clearTimeout() {}
  };
  vm.createContext(sandbox);
  vm.runInContext([runPauseSrc, armTimerSrc, destroyHlsSrc, loadM3u8Src, switchEpisodeSrc, initSrc, playEpisodeSrc].join('\n\n'), sandbox);

  sandbox.initPlayer('https://cdn.example/ep1.m3u8');
  assert.equal(createdHls.length, 1);
  createdHls[0].emit(FakeHls.Events.MANIFEST_PARSED);
  assert.equal(startPlayCalls, 1);
  fakeVideo.paused = false;

  // Switch while ep1 HLS is playing; detachMedia/destroy sets paused=true and fires pause
  events.length = 0;
  sandbox.playEpisode(1);
  assert.equal(events.indexOf('art.pause'), 0, 'art.pause must run before destroyCurrentHls');
  assert.ok(events.indexOf('hls.destroy') > events.indexOf('art.pause'));
  assert.equal(sandbox.userPaused, false, 'pause emitted by hls.destroy/detachMedia must not mark userPaused');

  // Even if an async queued pause event arrives right after switchEpisodeSource returns, userPaused stays false
  emitVideoPause();
  assert.equal(sandbox.userPaused, false, 'queued async pause after switch must not mark userPaused');

  // Next HLS episode MANIFEST_PARSED must autoplay normally
  assert.equal(createdHls.length, 2);
  createdHls[1].emit(FakeHls.Events.MANIFEST_PARSED);
  assert.equal(startPlayCalls, 2, 'new episode must still autoplay after switching from playing HLS');
});
