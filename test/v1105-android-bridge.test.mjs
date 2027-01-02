import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

function extractSaveStringAsFile(appSrc) {
  const start = appSrc.indexOf('function saveStringAsFile(');
  assert.ok(start >= 0, 'saveStringAsFile function should exist in js/app.js');
  let depth = 0;
  let bodyStart = -1;
  for (let i = start; i < appSrc.length; i++) {
    const ch = appSrc[i];
    if (ch === '{') {
      if (bodyStart === -1) bodyStart = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return appSrc.slice(start, i + 1);
    }
  }
  throw new Error('Could not find end of saveStringAsFile');
}

function loadSaveHelper(fnSrc, { libreTVApp } = {}) {
  const events = {
    blobCalls: [],
    createdUrls: [],
    revokedUrls: [],
    timers: [],
    appended: [],
    removed: [],
    clicked: 0
  };
  const sandbox = {
    setTimeout(fn, delay) {
      events.timers.push({ fn, delay });
      return events.timers.length;
    },
    window: {
      LibreTVApp: libreTVApp,
      URL: {
        createObjectURL(blob) {
          events.createdUrls.push(blob);
          return 'blob:test-url';
        },
        revokeObjectURL(url) {
          events.revokedUrls.push(url);
        }
      }
    },
    Blob: class FakeBlob {
      constructor(parts, options) {
        this.parts = parts;
        this.options = options;
        events.blobCalls.push({ parts, options });
      }
    },
    document: {
      createElement(tag) {
        return {
          tagName: tag.toUpperCase(),
          href: '',
          download: '',
          click() {
            events.clicked++;
          }
        };
      },
      body: {
        appendChild(el) {
          events.appended.push(el);
        },
        removeChild(el) {
          events.removed.push(el);
        }
      }
    }
  };
  vm.runInNewContext(fnSrc, sandbox);
  return { saveStringAsFile: sandbox.saveStringAsFile, events };
}

test('v1.10.5 Android build.gradle keeps versionCode >= 9 and versionName >= 1.2.4', async () => {
  const gradle = await read('android/app/build.gradle');
  const versionCode = Number(gradle.match(/versionCode\s+(\d+)/)?.[1] || 0);
  const versionName = gradle.match(/versionName\s+'(\d+\.\d+\.\d+)'/)?.[1] || '';
  assert.ok(versionCode >= 9, `expected versionCode >= 9, got ${versionCode}`);
  assert.match(versionName, /^\d+\.\d+\.\d+$/);
  const [maj, min, pat] = versionName.split('.').map(Number);
  assert.ok(
    maj > 1 || (maj === 1 && (min > 2 || (min === 2 && pat >= 4))),
    `expected versionName >= 1.2.4, got ${versionName}`
  );
});

test('v1.10.5 MainActivity contracts cover editor action, download listener, saveFile bridge, HTTP error back, discover null guard, and scheme case', async () => {
  const activity = await read('android/app/src/main/java/io/github/wxst/libretv/MainActivity.java');

  // 1. showSetup filters ACTION_UP and repeats while allowing soft-keyboard null event
  assert.match(activity, /static boolean shouldSubmitEditorAction\(boolean hasEvent, int eventAction, int repeatCount\)/);
  assert.match(activity, /eventAction != KeyEvent\.ACTION_DOWN/);
  assert.match(activity, /input\.setOnEditorActionListener\(\(v, actionId, event\) -> \{\s*if \(!shouldSubmitEditorAction\(/);

  // 2. DownloadListener wired with http/https validation and blob/data toast
  assert.match(activity, /webView\.setDownloadListener\(/);
  assert.match(activity, /"blob"\.equals\(prefix\) \|\| "data"\.equals\(prefix\)/);
  assert.match(activity, /App 内暂不支持直接保存该下载，请在浏览器中打开/);
  assert.match(activity, /Intent\.ACTION_VIEW, Uri\.parse\(url\.trim\(\)\)/);
  assert.match(activity, /Intent\.CATEGORY_BROWSABLE/);
  assert.match(activity, /catch \(ActivityNotFoundException e\)/);

  // 3. AppBridge.saveFile validates payload, sanitizes name, guards concurrency, serializes writes, supports TV fallback, cleans up in onDestroy
  assert.match(activity, /@JavascriptInterface\s+public boolean saveFile\(String fileName, String mimeType, String content\)/);
  assert.match(activity, /MAX_SAVE_FILE_BYTES\s*=\s*2 \* 1024 \* 1024/);
  assert.match(activity, /saveExecutor\s*=\s*Executors\.newSingleThreadExecutor/);
  assert.match(activity, /saveExecutor\.shutdown\(\)/);
  assert.doesNotMatch(activity, /saveExecutor\.shutdownNow\(\)/);
  assert.match(activity, /Intent\.ACTION_CREATE_DOCUMENT/);
  assert.match(activity, /Intent\.CATEGORY_OPENABLE/);
  assert.match(activity, /Intent\.EXTRA_TITLE/);
  assert.match(activity, /IllegalArgumentException \| UnsupportedOperationException/);
  assert.match(activity, /catch \(ActivityNotFoundException e\)/);
  assert.match(activity, /Environment\.DIRECTORY_DOWNLOADS/);
  assert.match(activity, /!dir\.isDirectory\(\) && !dir\.mkdirs\(\) && !dir\.isDirectory\(\)/);
  assert.match(activity, /resolveUniqueFallbackFile\(dir, safeName\)/);
  assert.match(activity, /isPathInsideDirectory\(canonicalBase, candidate\)/);
  assert.match(activity, /synchronized \(pendingSaveLock\)[\s\S]{0,220}if \(saveClosed \|\| isFinishing\(\) \|\| isDestroyed\(\) \|\| !isBridgeOriginAllowed\(\)\)/);
  assert.match(activity, /showSetup\(String error\)[\s\S]{0,240}clearPendingSave\(\)/);
  assert.match(activity, /main\.removeCallbacksAndMessages\(null\);\s*synchronized \(pendingSaveLock\)\s*\{\s*saveClosed = true;\s*pendingSaveContent = null;\s*pendingSaveFileName = null;\s*\}/);
  assert.match(activity, /requestCode == SAVE_DOCUMENT_REQUEST/);
  assert.match(activity, /if \(content == null\)\s*\{\s*showToast\(MSG_SAVE_EXPIRED\);\s*return;\s*\}/);

  // 4. showSiteErrorDialog allows back navigation and cancel when view.canGoBack() is true
  assert.match(activity, /boolean canGoBack = view\.canGoBack\(\);/);
  assert.match(activity, /\.setCancelable\(canGoBack\)/);
  assert.match(activity, /if \(canGoBack\) \{[\s\S]*?setNeutralButton\(ACTION_GO_BACK[\s\S]*?view\.goBack\(\)/);
  assert.match(activity, /setOnCancelListener[\s\S]*?view\.goBack\(\)/);

  // 5. discover() and control() share null-safe exception formatting
  assert.match(activity, /static String formatExceptionMessage\(Throwable error\)/);
  assert.match(activity, /error_dlna_discover_failed,\s*formatExceptionMessage\(e\)/);
  assert.doesNotMatch(activity, /error_dlna_discover_failed,\s*e\.getMessage\(\)/);

  // 6. shouldOverrideUrlLoading uses case-insensitive http/https check
  assert.match(activity, /"http"\.equalsIgnoreCase\(scheme\) \|\| "https"\.equalsIgnoreCase\(scheme\)/);
  assert.match(activity, /if \(isHttpScheme\(scheme\) && isSameSite\(uri\)\) return false;/);
});

test('v1.10.5 saveStringAsFile prefers LibreTVApp.saveFile and falls back to Blob download', async () => {
  const appSrc = await read('js/app.js');
  const fnSrc = extractSaveStringAsFile(appSrc);

  // Native bridge handles JSON save -> skips Blob download completely
  const calls = [];
  const nativeOk = loadSaveHelper(fnSrc, {
    libreTVApp: {
      saveFile(name, mime, content) {
        calls.push({ name, mime, content });
        return true;
      }
    }
  });
  nativeOk.saveStringAsFile('{"ok":true}', 'LibreTV-Settings_123.json');
  assert.deepEqual(calls, [{ name: 'LibreTV-Settings_123.json', mime: 'application/json', content: '{"ok":true}' }]);
  assert.equal(nativeOk.events.blobCalls.length, 0);
  assert.equal(nativeOk.events.clicked, 0);

  // Non-JSON file passes text/plain mime
  nativeOk.saveStringAsFile('hello', 'notes.txt');
  assert.equal(calls[1].mime, 'text/plain');

  // Bridge returning false -> falls back to Blob download
  const nativeFalse = loadSaveHelper(fnSrc, {
    libreTVApp: { saveFile: () => false }
  });
  nativeFalse.saveStringAsFile('{"ok":true}', 'cfg.json');
  assert.equal(nativeFalse.events.blobCalls.length, 1);
  assert.equal(nativeFalse.events.clicked, 1);
  assert.equal(nativeFalse.events.appended.length, 1);
  assert.equal(nativeFalse.events.removed.length, 1);
  assert.deepEqual(nativeFalse.events.revokedUrls, []);
  assert.equal(nativeFalse.events.timers.length, 1);
  assert.equal(nativeFalse.events.timers[0].delay, 1000);
  nativeFalse.events.timers[0].fn();
  assert.deepEqual(nativeFalse.events.revokedUrls, ['blob:test-url']);

  // Bridge throwing -> falls back to Blob download without throwing
  const nativeThrow = loadSaveHelper(fnSrc, {
    libreTVApp: {
      saveFile() {
        throw new Error('bridge error');
      }
    }
  });
  nativeThrow.saveStringAsFile('{"ok":true}', 'cfg.json');
  assert.equal(nativeThrow.events.blobCalls.length, 1);
  assert.equal(nativeThrow.events.clicked, 1);

  // Browser environment (no LibreTVApp) -> keeps Blob download unchanged
  const browser = loadSaveHelper(fnSrc);
  browser.saveStringAsFile('{"ok":true}', 'cfg.json');
  assert.equal(browser.events.blobCalls.length, 1);
  assert.equal(browser.events.appended[0].download, 'cfg.json');
  assert.equal(browser.events.clicked, 1);
});
