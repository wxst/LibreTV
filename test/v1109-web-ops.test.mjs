import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, chmod, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import vm from 'node:vm';

const execFileAsync = promisify(execFile);
const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

function extractFunction(src, fnName) {
  const start = src.indexOf(`function ${fnName}(`);
  assert.ok(start >= 0, `function ${fnName} should exist`);
  let depth = 0;
  let bodyStart = -1;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') {
      if (bodyStart === -1) bodyStart = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Could not find end of function ${fnName}`);
}

function makePanelMock() {
  const attrs = new Map();
  const classes = new Set(['show']);
  return {
    inert: false,
    classList: {
      remove: cls => classes.delete(cls),
      contains: cls => classes.has(cls)
    },
    setAttribute: (k, v) => attrs.set(k, v),
    getAttribute: k => attrs.get(k),
    hasClass: cls => classes.has(cls)
  };
}

test('v1.10.9 P2-7: libretv-update.sh checks shared js modules, parses PORT safely, and never self-overwrites /usr/local/bin', async () => {
  const script = await read('scripts/libretv-update.sh');
  const scriptPath = new URL('../scripts/libretv-update.sh', import.meta.url).pathname;

  // Must never overwrite /usr/local/bin/libretv-update.sh during timer pull
  assert.doesNotMatch(script, /\/usr\/local\/bin\/libretv-update\.sh/);

  // syntax_check includes the 4 shared JS modules
  for (const mod of [
    'js/customer_site.js',
    'js/hls-ad-filter.js',
    'js/search-filter.js',
    'js/douban-filter.js'
  ]) {
    assert.ok(script.includes(`"$APP_DIR/${mod}"`), `syntax_check should include ${mod}`);
  }

  // Extract PORT parser snippet and execute across edge cases
  const portStart = script.indexOf('# Read PORT from ENV_FILE');
  const portEnd = script.indexOf('\ngit_cmd()', portStart);
  assert.ok(portStart >= 0 && portEnd > portStart);
  const portBlock = script.slice(portStart, portEnd);

  const dir = await mkdtemp(join(tmpdir(), 'libretv-port-test-'));
  try {
    const cases = [
      ['PORT=9090\n', '9090'],
      ['  export PORT = "9091"  \n', '9091'],
      ["  PORT='9092'\n", '9092'],
      ['export PORT=9093\r\n', '9093'],
      ['PORT=0\n', '8080'],
      ['PORT=65536\n', '8080'],
      ['PORT=invalid\n', '8080'],
      ['PORT=""\n', '8080'],
      ['# no port here\n', '8080']
    ];
    for (const [envContent, expected] of cases) {
      const envFile = join(dir, 'libretv.env');
      await writeFile(envFile, envContent, 'utf8');
      const { stdout } = await execFileAsync('bash', ['-c', `set -euo pipefail\nENV_FILE="$1"\n${portBlock}\nprintf '%s' "$PORT"`, '_', envFile]);
      assert.equal(stdout, expected, `env=${JSON.stringify(envContent)}`);
    }

    // Syntax check actually rejects invalid JS in shared module
    const syntaxStart = script.indexOf('syntax_check() {');
    const syntaxEnd = script.indexOf('\nhealth_check()', syntaxStart);
    assert.ok(syntaxStart >= 0 && syntaxEnd > syntaxStart);
    const syntaxBlock = script.slice(syntaxStart, syntaxEnd);

    const appDir = join(dir, 'app');
    await mkdir(join(appDir, 'js'), { recursive: true });
    await writeFile(join(appDir, 'js/hls-ad-filter.js'), 'function broken( {\n', 'utf8');
    await assert.rejects(
      execFileAsync('bash', ['-c', `set -euo pipefail\nAPP_DIR="$1"\nNODE_BIN="$2"\n${syntaxBlock}\nsyntax_check`, '_', appDir, process.execPath])
    );

    // Valid JS passes
    await writeFile(join(appDir, 'js/hls-ad-filter.js'), 'export const ok = 1;\n', 'utf8');
    await execFileAsync('bash', ['-c', `set -euo pipefail\nAPP_DIR="$1"\nNODE_BIN="$2"\n${syntaxBlock}\nsyntax_check`, '_', appDir, process.execPath]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // Also ensure script itself passes bash -n
  await execFileAsync('bash', ['-n', scriptPath]);
});

test('v1.10.9 P2-8: sortSearchResultsStably sorts non-destructively and is wired before both groupResults calls', async () => {
  const appSrc = await read('js/app.js');
  const helperSrc = extractFunction(appSrc, 'sortSearchResultsStably');
  const sandbox = {};
  vm.runInNewContext(helperSrc, sandbox);

  const original = [
    { vod_name: 'Beta', source_name: 'Z' },
    { vod_name: 'Alpha', source_name: 'B' },
    { vod_name: 'Alpha', source_name: 'A' }
  ];
  const sorted = sandbox.sortSearchResultsStably(original);
  assert.notEqual(sorted, original, 'sortSearchResultsStably should not mutate input array');
  assert.deepEqual(
    Array.from(sorted, x => `${x.vod_name}:${x.source_name}`),
    ['Alpha:A', 'Alpha:B', 'Beta:Z']
  );
  assert.equal(original[0].vod_name, 'Beta', 'input array remains unchanged');

  // Both call sites use sortSearchResultsStably
  assert.match(appSrc, /currentSearchResults\s*=\s*sortSearchResultsStably\(filterYellowContentResults\(sourceResults\)\);/);
  assert.match(appSrc, /const visibleResults\s*=\s*sortSearchResultsStably\(filterYellowContentResults\(allResults\)\);/);
  assert.match(appSrc, /setTimeout\(\(\)\s*=>\s*window\.URL\.revokeObjectURL\(url\),\s*1000\);/);
});

test('v1.10.9 P2-9: TVMode.back closes player stats/help panels and drawer fallbacks set inert', async () => {
  const tvSrc = await read('js/tv-mode.js');
  const passwordSrc = await read('js/password.js');

  function runTvBack({ selectors = {}, ids = {}, windowProps = {}, artObj = null, lexicalPlayerStats = undefined }) {
    const context = {
      document: {
        documentElement: { classList: { add() {} } },
        querySelector: sel => selectors[sel] || null,
        getElementById: id => ids[id] || null
      },
      window: { ...windowProps },
      navigator: { userAgent: '' },
      location: { search: '' },
      localStorage: { getItem: () => null, setItem() {} },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
      art: artObj,
      playerStats: lexicalPlayerStats
    };
    vm.runInNewContext(tvSrc, context);
    const handled = context.window.LibreTVBack();
    return { handled, context };
  }

  // 1. Closes .player-stats-panel via window.playerStats.hide() before exiting fullscreen
  {
    let hiddenCalls = 0;
    const statsEl = { hidden: false };
    const artObj = { fullscreenWeb: true, fullscreen: false };
    const { handled } = runTvBack({
      selectors: { '.player-stats-panel:not([hidden])': statsEl },
      windowProps: { playerStats: { hide: () => { hiddenCalls++; statsEl.hidden = true; } } },
      artObj
    });
    assert.equal(handled, true);
    assert.equal(hiddenCalls, 1);
    assert.equal(artObj.fullscreenWeb, true, 'should not exit fullscreen while closing stats panel');
  }

  // 2. Falls back to lexical playerStats.hide() and then hidden = true
  {
    let hiddenCalls = 0;
    const statsEl = { hidden: false };
    const artObj = { fullscreenWeb: true };
    const { handled } = runTvBack({
      selectors: { '.player-stats-panel:not([hidden])': statsEl },
      lexicalPlayerStats: { hide: () => { hiddenCalls++; } },
      artObj
    });
    assert.equal(handled, true);
    assert.equal(hiddenCalls, 1);
    assert.equal(artObj.fullscreenWeb, true);
  }
  {
    const statsEl = { hidden: false };
    const { handled } = runTvBack({
      selectors: { '.player-stats-panel:not([hidden])': statsEl }
    });
    assert.equal(handled, true);
    assert.equal(statsEl.hidden, true);
  }

  // 3. Closes .player-shortcut-help before exiting fullscreen
  {
    const helpEl = { hidden: false };
    const artObj = { fullscreenWeb: true };
    const { handled } = runTvBack({
      selectors: { '.player-shortcut-help:not([hidden])': helpEl },
      artObj
    });
    assert.equal(handled, true);
    assert.equal(helpEl.hidden, true);
    assert.equal(artObj.fullscreenWeb, true);
  }

  // 4. TVMode.back() fallback drawer closes set inert = true and aria-hidden = 'true'
  for (const selector of ['#settingsPanel.show', '#historyPanel.show']) {
    const panel = makePanelMock();
    const { handled } = runTvBack({ selectors: { [selector]: panel } });
    assert.equal(handled, true);
    assert.equal(panel.hasClass('show'), false);
    assert.equal(panel.getAttribute('aria-hidden'), 'true');
    assert.equal(panel.inert, true);
    assert.equal(panel.getAttribute('inert'), '');
  }

  // 5. password.js handleAuthExpired() delegates to clearSensitiveViews(), whose fallback drawer closes set inert = true and aria-hidden = 'true'
  const settingsPanel = makePanelMock();
  const historyPanel = makePanelMock();
  const clearFnSrc = extractFunction(passwordSrc, 'clearSensitiveViews');
  const fnSrc = extractFunction(passwordSrc, 'handleAuthExpired');
  const pwSandbox = {
    authExpiredHandling: false,
    settingsPasswordUnlocked: true,
    window: {},
    document: {
      getElementById: id => id === 'settingsPanel' ? settingsPanel : id === 'historyPanel' ? historyPanel : null
    },
    clearSessionVerified() {},
    closeSettingsPasswordForm() {},
    showPasswordModal() {},
    setTimeout() {}
  };
  vm.runInNewContext(`${clearFnSrc}\n${fnSrc}`, pwSandbox);
  pwSandbox.handleAuthExpired();

  for (const panel of [settingsPanel, historyPanel]) {
    assert.equal(panel.hasClass('show'), false);
    assert.equal(panel.getAttribute('aria-hidden'), 'true');
    assert.equal(panel.inert, true);
    assert.equal(panel.getAttribute('inert'), '');
  }
});

test('v1.10.9 C-5: index-page.js runWhenReady runs immediately when search is ready and short-polls otherwise', async () => {
  const indexSrc = await read('js/index-page.js');

  function runIndexPage({ searchInitiallyReady, readyState = 'interactive', pathname = '/s=hello' }) {
    let domReadyHandler = null;
    const inputListeners = new Map();
    const searchInput = {
      value: '',
      addEventListener: (type, fn) => inputListeners.set(type, fn),
      removeEventListener: type => inputListeners.delete(type)
    };
    const timers = [];
    let searchCalls = 0;
    let historyCalls = 0;
    const sandbox = {
      Date,
      URLSearchParams,
      console,
      setTimeout: (fn, delay) => {
        timers.push({ fn, delay });
        return timers.length;
      },
      localStorage: { getItem: () => '1', setItem() {} },
      document: {
        readyState,
        addEventListener: (type, fn) => {
          if (type === 'DOMContentLoaded') domReadyHandler = fn;
        },
        removeEventListener() {},
        dispatchEvent() {},
        getElementById: id => id === 'searchInput' ? searchInput : null
      },
      window: {
        location: { pathname, search: '', href: `https://example.com${pathname}` },
        history: { replaceState: () => { historyCalls++; } },
        whenAuthReady: cb => cb(),
        isAuthReadyForApp: () => true,
        search: searchInitiallyReady ? () => { searchCalls++; } : undefined
      },
      CustomEvent: class { constructor(name, init) { this.name = name; this.detail = init?.detail; } },
      search: searchInitiallyReady ? () => { searchCalls++; } : undefined
    };
    vm.runInNewContext(indexSrc, sandbox);
    assert.ok(domReadyHandler, 'DOMContentLoaded listener should be registered');
    domReadyHandler();
    return {
      sandbox,
      timers,
      searchInput,
      inputListeners,
      getSearchCalls: () => searchCalls,
      getHistoryCalls: () => historyCalls
    };
  }

  // Case 1: fast path - executes immediately with zero delay timers
  const fast = runIndexPage({ searchInitiallyReady: true });
  assert.equal(fast.timers.length, 0, 'should not schedule fixed 300ms delay when already ready');
  assert.equal(fast.getSearchCalls(), 1);
  assert.equal(fast.getHistoryCalls(), 1);

  // Case 2: slow path - short-polls until search becomes available
  const slow = runIndexPage({ searchInitiallyReady: false });
  assert.equal(slow.getSearchCalls(), 0);
  assert.equal(slow.timers.length, 1);
  assert.ok(slow.timers[0].delay < 100, `expected short poll delay, got ${slow.timers[0].delay}`);
  let lateCalls = 0;
  slow.sandbox.window.search = () => { lateCalls++; };
  slow.sandbox.search = slow.sandbox.window.search;
  slow.timers[0].fn();
  assert.equal(lateCalls, 1);
  assert.equal(slow.getHistoryCalls(), 1);

  // Case 3: user edits input before ready -> cancels pending poll cleanly
  const cancelled = runIndexPage({ searchInitiallyReady: false });
  assert.equal(cancelled.timers.length, 1);
  cancelled.searchInput.value = 'other';
  cancelled.inputListeners.get('input')?.();
  let cancelledCalls = 0;
  cancelled.sandbox.window.search = () => { cancelledCalls++; };
  cancelled.sandbox.search = cancelled.sandbox.window.search;
  cancelled.timers[0].fn();
  assert.equal(cancelledCalls, 0);
  assert.equal(cancelled.getHistoryCalls(), 0);
});
