import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function extractFunction(src, name) {
  const asyncMarker = `async function ${name}(`;
  const syncMarker = `function ${name}(`;
  let start = src.indexOf(asyncMarker);
  if (start < 0) start = src.indexOf(syncMarker);
  assert.ok(start >= 0, `function ${name} not found`);
  const braceStart = src.indexOf('{', start);
  assert.ok(braceStart > start, `function ${name} body not found`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = braceStart; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i++; }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === '\\') { i++; continue; }
      if (ch === '`') inTemplate = false;
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inTemplate = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed function ${name}`);
}

function escapeHtmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function makeFakeElement(tag, { id = '', classes = [], dataset = {} } = {}) {
  const classSet = new Set(classes);
  const children = [];
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id,
    dataset: { ...dataset },
    style: { display: '', height: '' },
    hidden: false,
    innerHTML: '',
    textContent: '',
    scrollTop: 0,
    parentElement: null,
    parentNode: null,
    focusCalls: [],
    classList: {
      add: (...names) => names.forEach(n => classSet.add(n)),
      remove: (...names) => names.forEach(n => classSet.delete(n)),
      toggle: (n, force) => {
        const next = force === undefined ? !classSet.has(n) : Boolean(force);
        if (next) classSet.add(n); else classSet.delete(n);
        return next;
      },
      contains: n => classSet.has(n)
    },
    get children() { return children; },
    appendChild(child) {
      if (child.parentNode && child.parentNode !== el) {
        const prev = child.parentNode.children;
        const idx = prev.indexOf(child);
        if (idx >= 0) prev.splice(idx, 1);
      } else if (child.parentNode === el) {
        const idx = children.indexOf(child);
        if (idx >= 0) children.splice(idx, 1);
      }
      children.push(child);
      child.parentNode = el;
      child.parentElement = el;
      return child;
    },
    insertBefore(node, ref) {
      const existingIdx = children.indexOf(node);
      if (existingIdx >= 0) children.splice(existingIdx, 1);
      if (ref == null) {
        children.push(node);
      } else {
        const refIdx = children.indexOf(ref);
        if (refIdx >= 0) children.splice(refIdx, 0, node);
        else children.push(node);
      }
      node.parentNode = el;
      node.parentElement = el;
      return node;
    },
    remove() {
      if (el.parentNode) {
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
        el.parentElement = null;
      }
    },
    contains(target) {
      if (target === el) return true;
      return children.some(c => c.contains?.(target));
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (list) listeners.set(type, list.filter(x => x !== fn));
    },
    focus(opts) {
      el.focusCalls.push(opts || null);
      if (el._ownerDoc) el._ownerDoc.activeElement = el;
    },
    querySelectorAll(sel) {
      const out = [];
      const visit = node => {
        for (const child of node.children) {
          if (matchesSimpleSelector(child, sel)) out.push(child);
          visit(child);
        }
      };
      visit(el);
      return out;
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] || null;
    }
  };
  return el;
}

function matchesSimpleSelector(el, sel) {
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
  if (sel.startsWith('[') && sel.endsWith(']')) {
    const attr = sel.slice(1, -1);
    return el.getAttribute(attr) !== null;
  }
  return el.tagName === sel.toUpperCase();
}

// ---------------------------------------------------------------------------
// V06: disable Artplayer built-in reconnect & remove dead window.isSwitchingVideo
// ---------------------------------------------------------------------------
test('V06: Artplayer.RECONNECT_TIME_MAX is disabled and dead window.isSwitchingVideo is removed', async () => {
  const [playerSrc, artSrc] = await Promise.all([
    read('js/player.js'),
    read('libs/artplayer.min.js')
  ]);
  assert.match(artSrc, /RECONNECT_TIME_MAX/, 'artplayer must expose RECONNECT_TIME_MAX');
  assert.match(playerSrc, /^\s*Artplayer\.RECONNECT_TIME_MAX\s*=\s*0;/m);
  assert.doesNotMatch(playerSrc, /window\.isSwitchingVideo/);
  assert.doesNotMatch(playerSrc, /\bisSwitchingVideo\b/);
});

// ---------------------------------------------------------------------------
// V07: player-download.js resolveUrl, serialized writer abort, loadScript cleanup
// ---------------------------------------------------------------------------
test('V07: resolveUrl handles relative bases and proxied playlists without double-wrapping', async () => {
  const src = await read('js/player-download.js');
  const loadWithOrigin = (origin, sourceUtils = null) => {
    const win = { location: { origin } };
    if (sourceUtils) win.SourceUtils = sourceUtils;
    const sandbox = { window: win, location: { origin }, console, URL, TextDecoder };
    vm.runInNewContext(src, sandbox);
    return sandbox.window.PlayerDownload.logic;
  };

  const logic = loadWithOrigin('https://tv.example');
  const proxiedMaster = '/proxy/' + encodeURIComponent('https://cdn.example/v/master.m3u8');
  const proxiedMedia = '/proxy/' + encodeURIComponent('https://cdn.example/v/720/index.m3u8');

  assert.equal(
    logic.resolveUrl('720/index.m3u8', '/hls/master.m3u8'),
    'https://tv.example/hls/720/index.m3u8'
  );
  assert.equal(
    logic.resolveUrl('720/index.m3u8', proxiedMaster),
    'https://tv.example/proxy/' + encodeURIComponent('https://cdn.example/v/720/index.m3u8')
  );
  assert.equal(
    logic.resolveUrl('/keys/k1.key', proxiedMedia),
    'https://tv.example/proxy/' + encodeURIComponent('https://cdn.example/keys/k1.key')
  );
  assert.equal(
    logic.resolveUrl('init.mp4', proxiedMedia),
    'https://tv.example/proxy/' + encodeURIComponent('https://cdn.example/v/720/init.mp4')
  );
  // Already proxied URI must never be double-wrapped
  const alreadyProxied = '/proxy/' + encodeURIComponent('https://cdn.example/v/720/seg1.ts');
  assert.equal(
    logic.resolveUrl(alreadyProxied, proxiedMedia),
    'https://tv.example' + alreadyProxied
  );

  // Full parsePlaylist with relative /proxy/ base resolves variant, key, map and segments
  const parsed = logic.parsePlaylist(`#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="/keys/k.key"
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4,
seg0.ts
#EXTINF:4,
${alreadyProxied}`, proxiedMedia);
  assert.equal(parsed.segments.length, 2);
  assert.equal(parsed.segments[0].key.uri, 'https://tv.example/proxy/' + encodeURIComponent('https://cdn.example/keys/k.key'));
  assert.equal(parsed.segments[0].map.url, 'https://tv.example/proxy/' + encodeURIComponent('https://cdn.example/v/720/init.mp4'));
  assert.equal(parsed.segments[0].url, 'https://tv.example/proxy/' + encodeURIComponent('https://cdn.example/v/720/seg0.ts'));
  assert.equal(parsed.segments[1].url, 'https://tv.example' + alreadyProxied);

  // Reuses window.SourceUtils.parseProxyUrl when present
  let reused = 0;
  const logicWithUtils = loadWithOrigin('https://tv.example', {
    parseProxyUrl(raw) {
      reused++;
      if (!String(raw).startsWith('/proxy/')) return null;
      return { proxyUrl: 'https://tv.example' + raw, targetUrl: decodeURIComponent(String(raw).slice(7)), search: '', hash: '' };
    }
  });
  assert.equal(
    logicWithUtils.resolveUrl('a.ts', proxiedMedia),
    'https://tv.example/proxy/' + encodeURIComponent('https://cdn.example/v/720/a.ts')
  );
  assert.ok(reused > 0, 'should reuse SourceUtils.parseProxyUrl');

  // Non-http(s) /proxy/seg.ts and protocol-relative cross-origin //other.host/proxy/... must NOT be treated as same-origin proxied URLs
  assert.equal(
    logic.resolveUrl('/proxy/seg.ts', proxiedMedia),
    'https://tv.example/proxy/' + encodeURIComponent('https://cdn.example/proxy/seg.ts')
  );
  assert.equal(
    logicWithUtils.resolveUrl('/proxy/seg.ts', proxiedMedia),
    'https://tv.example/proxy/' + encodeURIComponent('https://cdn.example/proxy/seg.ts')
  );
  const crossProtoRel = '//other.host/proxy/' + encodeURIComponent('https://cdn.example/v/720/a.ts');
  assert.equal(
    logic.resolveUrl(crossProtoRel, proxiedMedia),
    'https://tv.example/proxy/' + encodeURIComponent('https://other.host/proxy/' + encodeURIComponent('https://cdn.example/v/720/a.ts'))
  );
  // Protocol-relative cross-origin URL as base must also be rejected as non-proxied
  assert.equal(
    logic.resolveUrl('b.ts', crossProtoRel),
    'https://other.host/proxy/b.ts'
  );
  // Without origin, protocol-relative //other.host/proxy/... must not be treated as proxied either
  const logicNoOrigin = loadWithOrigin('');
  assert.equal(
    logicNoOrigin.resolveUrl('b.ts', crossProtoRel),
    'b.ts'
  );
  assert.equal(
    logicNoOrigin.resolveUrl('b.ts', proxiedMedia),
    '/proxy/' + encodeURIComponent('https://cdn.example/v/720/b.ts')
  );
  // SourceUtils returning cross-origin proxyUrl must be rejected
  const logicCrossUtils = loadWithOrigin('https://tv.example', {
    parseProxyUrl(raw) {
      if (String(raw).startsWith('//other.host/proxy/')) {
        return { proxyUrl: 'https:' + raw, targetUrl: decodeURIComponent(raw.slice('//other.host/proxy/'.length)) };
      }
      if (!String(raw).startsWith('/proxy/')) return null;
      return { proxyUrl: 'https://tv.example' + raw, targetUrl: decodeURIComponent(String(raw).slice(7)), search: '', hash: '' };
    }
  });
  assert.equal(
    logicCrossUtils.resolveUrl(crossProtoRel, proxiedMedia),
    'https://tv.example/proxy/' + encodeURIComponent('https://other.host/proxy/' + encodeURIComponent('https://cdn.example/v/720/a.ts'))
  );
});

test('V07: createJob waits for in-flight writer.write before calling writer.abort on failure', async () => {
  const src = await read('js/player-download.js');
  const events = [];
  let releaseWrite;
  const writeGate = new Promise(resolve => { releaseWrite = resolve; });
  let writeStartedResolve;
  const writeStarted = new Promise(resolve => { writeStartedResolve = resolve; });

  let fetchCalls = 0;
  const fakeStream = {
    async write(chunk) {
      events.push(`write:start:${chunk.byteLength}`);
      if (events.filter(e => e.startsWith('write:start')).length === 1) {
        writeStartedResolve();
        await writeGate;
      }
      events.push(`write:end:${chunk.byteLength}`);
    },
    async close() { events.push('close'); },
    async abort() { events.push('abort'); }
  };

  const sandbox = {
    window: {
      location: { origin: 'https://tv.example' },
      PlayerUrlUtils: { isM3u8Url: u => u.includes('.m3u8') },
      showSaveFilePicker: async () => ({ createWritable: async () => fakeStream })
    },
    location: { origin: 'https://tv.example' },
    console,
    URL,
    TextDecoder,
    TextEncoder,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    async fetch(url, opts) {
      fetchCalls++;
      if (url.endsWith('index.m3u8')) {
        const body = new TextEncoder().encode('#EXTM3U\n#EXTINF:2,\nseg0.ts\n#EXTINF:2,\nseg1.ts\n#EXT-X-ENDLIST\n');
        return { ok: true, status: 200, url, headers: new Map(), async arrayBuffer() { return body.buffer; } };
      }
      if (url.endsWith('seg0.ts')) {
        const body = new Uint8Array([1, 2, 3, 4]);
        return { ok: true, status: 200, url, headers: new Map(), async arrayBuffer() { return body.buffer; } };
      }
      if (url.endsWith('seg1.ts')) {
        await writeStarted;
        // Fail seg1 while seg0's writer.write is actively in flight!
        return { ok: false, status: 404, url, headers: new Map(), body: { async cancel() {} } };
      }
      throw new Error(`unexpected fetch: ${url} (${Boolean(opts?.signal)})`);
    }
  };
  vm.runInNewContext(src, sandbox);
  const job = sandbox.window.PlayerDownload.logic.createJob({
    url: 'https://cdn.example/index.m3u8',
    fileName: 'test',
    filterAds: false,
    format: 'ts'
  });

  await writeStarted;
  // Give seg1's 404 time to enter catch handler while write is still blocked
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(!events.includes('abort'), 'writer.abort must NOT run while writer.write is still in flight');
  releaseWrite();

  await assert.rejects(job.promise, /HTTP 404/);
  assert.ok(fetchCalls >= 3);
  assert.deepEqual(events, ['write:start:4', 'write:end:4', 'abort']);
});

test('V07: loadScript removes failed <script> node so subsequent retry can succeed', async () => {
  const src = await read('js/player-download.js');
  const headChildren = [];
  const created = [];
  const document = {
    createElement(tag) {
      const node = {
        tagName: tag.toUpperCase(),
        src: '',
        onload: null,
        onerror: null,
        removed: false,
        remove() {
          node.removed = true;
          const idx = headChildren.indexOf(node);
          if (idx >= 0) headChildren.splice(idx, 1);
        }
      };
      created.push(node);
      return node;
    },
    head: {
      appendChild(node) { headChildren.push(node); }
    }
  };
  const sandbox = { window: {}, document, console, URL, TextDecoder };
  vm.runInNewContext(src, sandbox);
  const { loadScript } = sandbox.window.PlayerDownload.logic;

  const first = loadScript('libs/mux-mp4.min.js');
  assert.equal(headChildren.length, 1);
  created[0].onerror();
  await assert.rejects(first, /转换组件加载失败/);
  assert.equal(created[0].removed, true, 'failed script element must be removed');
  assert.equal(headChildren.length, 0);

  const second = loadScript('libs/mux-mp4.min.js');
  assert.equal(headChildren.length, 1);
  created[1].onload();
  await second;
});

// ---------------------------------------------------------------------------
// V08: saveToHistory URLSearchParams + clearPlaybackTimers clears progressSaveInterval
// ---------------------------------------------------------------------------
test('V08: saveToHistory uses URLSearchParams and preserves year, kind and episodeName', async () => {
  const playerSrc = await read('js/player.js');
  const saveSrc = extractFunction(playerSrc, 'saveToHistory');
  assert.match(saveSrc, /new URLSearchParams\(\)/);

  const store = new Map();
  const sandbox = {
    URLSearchParams,
    Date,
    Math,
    JSON,
    currentEpisodes: ['https://cdn.example/ep1.m3u8?a=1&b=2'],
    currentEpisodeNames: ['第1期 上&下'],
    currentEpisodeIndex: 0,
    currentVideoUrl: 'https://cdn.example/ep1.m3u8?a=1&b=2',
    currentVideoTitle: '测试 剧集 #1',
    art: { video: { currentTime: 95.8, duration: 2400 } },
    location: { search: '?source=ysgc&id=123&year=2025&kind=variety' },
    window: {
      location: { search: '?source=ysgc&id=123&year=2025&kind=variety' },
      QuickPlay: { historyInfo: () => ({ movieYear: '2025', movieKind: 'variety', episodeName: '第1期 上&下' }) }
    },
    localStorage: {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v))
    }
  };
  vm.runInNewContext(saveSrc, sandbox);
  sandbox.saveToHistory();

  const history = JSON.parse(store.get('viewingHistory'));
  assert.equal(history.length, 1);
  const parsedUrl = new URL(history[0].url, 'https://tv.example/');
  assert.equal(parsedUrl.searchParams.get('url'), 'https://cdn.example/ep1.m3u8?a=1&b=2');
  assert.equal(parsedUrl.searchParams.get('title'), '测试 剧集 #1');
  assert.equal(parsedUrl.searchParams.get('source'), 'ysgc');
  assert.equal(parsedUrl.searchParams.get('source_code'), 'ysgc');
  assert.equal(parsedUrl.searchParams.get('id'), '123');
  assert.equal(parsedUrl.searchParams.get('index'), '0');
  assert.equal(parsedUrl.searchParams.get('position'), '95');
  assert.equal(parsedUrl.searchParams.get('year'), '2025');
  assert.equal(parsedUrl.searchParams.get('kind'), 'variety');
  assert.equal(parsedUrl.searchParams.get('episodeName'), '第1期 上&下');
});

test('V08: clearPlaybackTimers clears progressSaveInterval alongside timeout timers', async () => {
  const playerSrc = await read('js/player.js');
  const clearSrc = extractFunction(playerSrc, 'clearPlaybackTimers');
  const clearedTimeouts = [];
  const clearedIntervals = [];
  const sandbox = {
    saveHistoryTimer: 't1',
    playNextTimer: 't2',
    loadingHintTimer: 't3',
    progressSaveInterval: 'i1',
    clearTimeout: id => clearedTimeouts.push(id),
    clearInterval: id => clearedIntervals.push(id)
  };
  vm.runInNewContext(clearSrc, sandbox);
  sandbox.clearPlaybackTimers();
  assert.deepEqual(clearedTimeouts, ['t1', 't2', 't3']);
  assert.deepEqual(clearedIntervals, ['i1']);
  assert.equal(sandbox.saveHistoryTimer, null);
  assert.equal(sandbox.playNextTimer, null);
  assert.equal(sandbox.loadingHintTimer, null);
  assert.equal(sandbox.progressSaveInterval, null);
  assert.match(extractFunction(playerSrc, 'initPlayer'), /clearPlaybackTimers\s*\(/);
});

// ---------------------------------------------------------------------------
// V09: closeDanmakuPanel, oncontextmenu, resource reorder, quality bitrate tags
// ---------------------------------------------------------------------------
test('V09: danmaku-panel exposes window.closeDanmakuPanel returning focus to host', async () => {
  const src = await read('js/danmaku-panel.js');
  const host = makeFakeElement('div', { id: 'art-host' });
  const fakeSlider = makeFakeElement('div', { classes: ['dm-slider'] });
  const visibleBtn = makeFakeElement('button');
  const colorfulBtn = makeFakeElement('button');
  const statusEl = makeFakeElement('p', { classes: ['dm-status'] });
  const autofixEl = makeFakeElement('p', { classes: ['dm-autofix'] });
  const doc = {
    activeElement: null,
    createElement(tag) {
      const node = makeFakeElement(tag);
      node._ownerDoc = doc;
      // Provide minimal element lookup for render() and open()
      Object.defineProperty(node, 'querySelector', {
        value(sel) {
          if (sel === '.dm-slider') return fakeSlider;
          if (sel === '[data-act="visible"]') return visibleBtn;
          if (sel === '[data-act="colorful"]') return colorfulBtn;
          if (sel === '.dm-status') return statusEl;
          if (sel === '.dm-autofix') return autofixEl;
          return null;
        }
      });
      Object.defineProperty(node, 'querySelectorAll', {
        value() { return []; }
      });
      return node;
    }
  };
  host._ownerDoc = doc;
  fakeSlider._ownerDoc = doc;

  const sandbox = {
    window: {},
    document: doc,
    console,
    localStorage: { getItem: () => null, setItem() {} }
  };
  vm.runInNewContext(src, sandbox);

  assert.equal(typeof sandbox.window.closeDanmakuPanel, 'function');
  assert.equal(sandbox.window.closeDanmakuPanel(), false, 'returns false when no panel exists');

  const panel = sandbox.window.DanmakuPanel.create({
    host,
    getState: () => ({ visible: true, density: 'normal', autoFix: 0, summary: '' }),
    onStyle() {},
    onDensity() {},
    onVisible() {}
  });
  assert.equal(sandbox.window.closeDanmakuPanel(), false, 'returns false when panel is closed');

  panel.open();
  assert.equal(panel.isOpen, true);
  assert.equal(sandbox.window.closeDanmakuPanel(), true, 'closes open panel and returns true');
  assert.equal(panel.isOpen, false);
  assert.equal(host.focusCalls.length, 1, 'restores focus to host');
  assert.deepEqual(plain(host.focusCalls[0]), { preventScroll: true });
  assert.equal(sandbox.window.closeDanmakuPanel(), false, 'subsequent call returns false');

  panel.open();
  panel.destroy();
  assert.equal(sandbox.window.closeDanmakuPanel(), false, 'returns false after destroy');

  // player.js must NOT declare a top-level function closeDanmakuPanel() that would hoist and overwrite danmaku-panel.js
  const playerSrc = await read('js/player.js');
  assert.doesNotMatch(playerSrc, /^\s*function\s+closeDanmakuPanel\s*\(/m);
  const existingClose = () => 'from-danmaku-panel';
  const fallbackSandbox = { window: { closeDanmakuPanel: existingClose }, danmakuPanel: null };
  const guardIdx = playerSrc.indexOf("if (typeof window.closeDanmakuPanel !== 'function')");
  assert.ok(guardIdx > 0);
  const guardEnd = playerSrc.indexOf('\n}', guardIdx) + 2;
  vm.runInNewContext(playerSrc.slice(guardIdx, guardEnd), fallbackSandbox);
  assert.equal(fallbackSandbox.window.closeDanmakuPanel, existingClose, 'must preserve danmaku-panel.js implementation');

  const noPanelSandbox = { window: {}, danmakuPanel: { isOpen: true, closed: false, close() { this.isOpen = false; this.closed = true; } } };
  vm.runInNewContext(playerSrc.slice(guardIdx, guardEnd), noPanelSandbox);
  assert.equal(noPanelSandbox.window.closeDanmakuPanel(), true);
  assert.equal(noPanelSandbox.danmakuPanel.closed, true);
  assert.equal(noPanelSandbox.window.closeDanmakuPanel(), false);
});

test('V09: oncontextmenu reuses isMobilePlaybackDevice for desktop, TV, phone and iPadOS', async () => {
  const playerSrc = await read('js/player.js');
  const isMobileSrc = extractFunction(playerSrc, 'isMobilePlaybackDevice');
  const longPressSrc = extractFunction(playerSrc, 'setupLongPressSpeedControl');
  assert.doesNotMatch(longPressSrc, /\/Android\|webOS/);

  const testCase = ({ ua, platform = 'MacIntel', maxTouchPoints = 0, tv = false }) => {
    const playerEl = makeFakeElement('div');
    const sandbox = {
      navigator: { userAgent: ua, platform, maxTouchPoints },
      window: { TVMode: { active: tv } },
      art: { video: { addEventListener() {} }, template: { $player: playerEl } },
      document: { getElementById: () => playerEl }
    };
    vm.runInNewContext(`${isMobileSrc}\n${longPressSrc}`, sandbox);
    sandbox.setupLongPressSpeedControl();
    return playerEl.oncontextmenu();
  };

  assert.equal(testCase({ ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)' }), true, 'desktop allows context menu');
  assert.equal(testCase({ ua: 'Mozilla/5.0 (Linux; Android 11; TV)', tv: true }), true, 'TV allows context menu');
  assert.equal(testCase({ ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' }), false, 'phone disables context menu');
  assert.equal(testCase({ ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5 }), false, 'iPadOS disables context menu');
});

test('V09: resource switch list gently reorders by SourceSpeed.scoreResult + version while preserving focus and scroll', async () => {
  const [playerSrc, speedSrc] = await Promise.all([
    read('js/player.js'),
    read('js/source-speed.js')
  ]);
  const scoreSrc = extractFunction(playerSrc, 'scoreResourceSpeedForSort');
  const compareSrc = extractFunction(playerSrc, 'compareResourceSwitchRows');
  const reorderSrc = extractFunction(playerSrc, 'reorderResourceSwitchRows');

  const speedSandbox = { window: {}, console, URL, performance: { now: () => 0 }, AbortController, setTimeout, clearTimeout };
  vm.runInNewContext(speedSrc, speedSandbox);

  const modalContent = makeFakeElement('div', { id: 'modalContent' });
  const list = makeFakeElement('div', { classes: ['resource-switch-grid'] });
  modalContent.appendChild(list);
  modalContent.scrollTop = 180;

  const doc = { activeElement: null };
  const makeRow = (name, { current = false, order = 0, versionRank = 3, measured = null } = {}) => {
    const row = makeFakeElement('div', {
      classes: ['resource-switch-row'],
      dataset: { current: String(current), order: String(order), versionRank: String(versionRank), speedState: 'pending', speedScore: '-1' }
    });
    row.name = name;
    const btn = makeFakeElement('button');
    btn._ownerDoc = doc;
    row.appendChild(btn);
    list.appendChild(row);
    if (measured) {
      const scored = sandbox.scoreResourceSpeedForSort(measured);
      row.dataset.speedState = scored.state;
      row.dataset.speedScore = String(scored.score);
    }
    return { row, btn };
  };

  const sandbox = {
    document: doc,
    window: { SourceSpeed: speedSandbox.window.SourceSpeed }
  };
  vm.runInNewContext(`${scoreSrc}\n${compareSrc}\n${reorderSrc}`, sandbox);

  const rCurrent = makeRow('current', { current: true, order: 0, versionRank: 3, measured: { kbps: 100, latencyMs: 500, verdict: 'slow' } });
  const rFailed = makeRow('failed', { order: 1, versionRank: 5, measured: { kbps: -1, error: '失败' } });
  const rPending = makeRow('pending', { order: 2, versionRank: 4 });
  const rCam = makeRow('cam-fast', { order: 3, versionRank: 1, measured: { kbps: 5000, latencyMs: 20, verdict: 'smooth' } });
  const rSlowHd = makeRow('slow-hd', { order: 4, versionRank: 4, measured: { kbps: 200, latencyMs: 300, verdict: 'slow' } });
  const rSmoothHd = makeRow('smooth-hd', { order: 5, versionRank: 4, measured: { kbps: 1500, latencyMs: 80, verdict: 'smooth' } });
  const rSmooth1080 = makeRow('smooth-1080', { order: 6, versionRank: 5, measured: { kbps: 1200, latencyMs: 120, verdict: 'smooth' } });

  // Simulate user keyboard focus on rSmoothHd's button before reorder, and simulate browser blurring on insertBefore
  doc.activeElement = rSmoothHd.btn;
  const origInsertBefore = list.insertBefore.bind(list);
  list.insertBefore = (node, ref) => {
    const res = origInsertBefore(node, ref);
    doc.activeElement = null;
    modalContent.scrollTop = 0;
    return res;
  };

  assert.equal(sandbox.reorderResourceSwitchRows(list), true);
  assert.deepEqual(
    list.children.map(r => r.name),
    ['current', 'smooth-1080', 'smooth-hd', 'slow-hd', 'cam-fast', 'pending', 'failed']
  );
  assert.equal(doc.activeElement, rSmoothHd.btn, 'focus must be restored to the same button');
  assert.deepEqual(plain(rSmoothHd.btn.focusCalls[0]), { preventScroll: true });
  assert.equal(modalContent.scrollTop, 180, 'scrollTop must be preserved');
  assert.equal(sandbox.reorderResourceSwitchRows(list), false, 'second pass is a no-op');
});

test('V09: buildHlsQualityOptions distinguishes same-height streams with different bitrates', async () => {
  const playerSrc = await read('js/player.js');
  const formatSrc = extractFunction(playerSrc, 'formatQualityBitrate');
  const buildSrc = extractFunction(playerSrc, 'buildHlsQualityOptions');

  const run = (levels, currentLevel = -1) => {
    const sandbox = { currentHls: { levels, currentLevel } };
    vm.runInNewContext(`${formatSrc}\n${buildSrc}`, sandbox);
    return plain(sandbox.buildHlsQualityOptions());
  };

  assert.deepEqual(
    run([
      { height: 1080, bitrate: 4200000 },
      { height: 1080, bitrate: 2100000 },
      { height: 720, bitrate: 1200000 }
    ], 1),
    [
      { html: '自动', level: -1, default: false },
      { html: '1080p · 4.2M', level: 0, default: false },
      { html: '1080p · 2.1M', level: 1, default: true },
      { html: '720p', level: 2, default: false }
    ]
  );

  // Exact duplicates (same height + same bitrate) still collapse cleanly without noisy suffix
  assert.deepEqual(
    run([
      { height: 1080, bitrate: 4200000 },
      { height: 1080, bitrate: 4200000 }
    ]),
    [
      { html: '自动', level: -1, default: true },
      { html: '1080p', level: 0, default: false }
    ]
  );

  // Mixed bitrate + unknown bitrate at same height stay distinct
  assert.deepEqual(
    run([
      { height: 1080, bitrate: 4200000 },
      { height: 1080, bitrate: 0 }
    ]),
    [
      { html: '自动', level: -1, default: true },
      { html: '1080p · 4.2M', level: 0, default: false },
      { html: '1080p · 线路 2', level: 1, default: false }
    ]
  );
});

// ---------------------------------------------------------------------------
// V10: null-safe setPlayerLoading, 10s slow-loading switch button, showError focus
// ---------------------------------------------------------------------------
test('V10: setPlayerLoading is null-safe and no bare player-loading style.display remains', async () => {
  const playerSrc = await read('js/player.js');
  assert.doesNotMatch(playerSrc, /document\.getElementById\(['"]player-loading['"]\)\.style\.display/);

  const fnSrc = extractFunction(playerSrc, 'setPlayerLoading');
  // Missing node: must not throw
  const missingSandbox = {
    document: { querySelectorAll: () => [], getElementById: () => null },
    escapeHtmlAttr
  };
  vm.runInNewContext(fnSrc, missingSandbox);
  assert.doesNotThrow(() => missingSandbox.setPlayerLoading(true, '加载中'));
  assert.doesNotThrow(() => missingSandbox.setPlayerLoading(false));

  // Multiple nodes: updates all of them and escapes message
  const n1 = { style: { display: 'none' }, innerHTML: '' };
  const n2 = { style: { display: 'none' }, innerHTML: '' };
  const multiSandbox = {
    document: { querySelectorAll: () => [n1, n2], getElementById: () => n1 },
    escapeHtmlAttr
  };
  vm.runInNewContext(fnSrc, multiSandbox);
  multiSandbox.setPlayerLoading(true, '加载<script>');
  assert.equal(n1.style.display, 'flex');
  assert.equal(n2.style.display, 'flex');
  assert.match(n1.innerHTML, /加载&lt;script&gt;/);
  multiSandbox.setPlayerLoading(false);
  assert.equal(n1.style.display, 'none');
  assert.equal(n2.style.display, 'none');
});

test('V10: 10s slow-loading hint renders switch-resource button and showError focuses primary button', async () => {
  const playerSrc = await read('js/player.js');
  const armSrc = extractFunction(playerSrc, 'armLoadingHintTimer');
  const showErrorSrc = extractFunction(playerSrc, 'showError');
  const setLoadingSrc = extractFunction(playerSrc, 'setPlayerLoading');

  const loadingEl = { style: { display: 'flex' }, innerHTML: '' };
  let scheduledFn = null;
  const armSandbox = {
    loadingHintTimer: null,
    art: { video: { currentTime: 0 } },
    document: { getElementById: id => (id === 'player-loading' ? loadingEl : null) },
    clearTimeout() {},
    setTimeout(fn, delay) {
      assert.equal(delay, 10000);
      scheduledFn = fn;
      return 1;
    }
  };
  vm.runInNewContext(armSrc, armSandbox);
  armSandbox.armLoadingHintTimer();
  assert.equal(typeof scheduledFn, 'function');
  scheduledFn();
  assert.match(loadingEl.innerHTML, /<div class="error-actions">[\s\S]*class="loading-switch-btn error-action-primary"[\s\S]*切换资源[\s\S]*<\/div>/);
  assert.match(loadingEl.innerHTML, /showResourceSwitchModal\(\)/);

  const focusCalls = [];
  const primaryBtn = { focus: opts => focusCalls.push(opts || null) };
  const errorEl = { style: { display: 'none' } };
  const errorMsgEl = { textContent: '' };
  const errorSubEl = { textContent: '' };
  const errorActionsEl = {
    innerHTML: '',
    querySelector: sel => (sel === '.error-action-primary' ? primaryBtn : null)
  };
  const errSandbox = {
    art: { video: { currentTime: 0 } },
    currentVideoUrl: 'https://cdn.example/fail.m3u8',
    window: { QuickPlay: { onError: () => false } },
    escapeHtmlAttr,
    classifyPlaybackError: msg => ({ title: '播放失败', message: msg.message, actionLabel: '一键切换资源' }),
    document: {
      querySelectorAll: sel => (sel === '#player-loading' ? [loadingEl] : []),
      getElementById: id => ({
        'player-loading': loadingEl,
        error: errorEl,
        'error-message': errorMsgEl,
        'error-message-sub': errorSubEl,
        'error-actions': errorActionsEl
      }[id] || null)
    }
  };
  vm.runInNewContext(`${setLoadingSrc}\n${showErrorSrc}`, errSandbox);
  errSandbox.showError('网络超时');
  assert.equal(loadingEl.style.display, 'none');
  assert.equal(errorEl.style.display, 'flex');
  assert.equal(focusCalls.length, 1);
  assert.deepEqual(plain(focusCalls[0]), { preventScroll: true });
});
