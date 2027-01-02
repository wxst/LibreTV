import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const execFileAsync = promisify(execFile);
const read = rel => readFile(new URL(`../${rel}`, import.meta.url), 'utf8');
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeElement(initial = {}) {
  const listeners = new Map();
  const children = new Map();
  const classSet = new Set();
  const el = {
    hidden: Boolean(initial.hidden),
    disabled: Boolean(initial.disabled),
    value: initial.value ?? 0,
    textContent: initial.textContent ?? '',
    attrs: { ...(initial.attrs || {}) },
    classList: {
      add: cls => classSet.add(cls),
      remove: cls => classSet.delete(cls),
      contains: cls => classSet.has(cls)
    },
    setAttribute(name, val) {
      this.attrs[name] = String(val);
    },
    getAttribute(name) {
      return this.attrs[name] ?? null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    click() {
      for (const fn of listeners.get('click') || []) fn({ preventDefault() {} });
    },
    querySelector(sel) {
      return children.get(sel) || null;
    },
    registerChild(sel, child) {
      children.set(sel, child);
      return child;
    }
  };
  return el;
}

function createAndroidAppHarness({ libreTVApp, fetchImpl, whenAuthReadyImpl } = {}) {
  const card = makeElement({ hidden: true });
  const siteEl = card.registerChild('.android-app-site', makeElement());
  const verEl = card.registerChild('.android-app-version', makeElement());
  const updateBox = card.registerChild('.android-app-update-box', makeElement({ hidden: true }));
  const updateText = card.registerChild('.android-app-update-text', makeElement());
  const updateProgress = card.registerChild('.android-app-update-progress', makeElement({ hidden: true }));
  const checkBtn = card.registerChild('.android-app-check-update', makeElement());
  const installBtn = card.registerChild('.android-app-install-update', makeElement({ hidden: true }));
  const downloadLink = card.registerChild('.android-app-download-update', makeElement({ hidden: true }));
  const cancelBtn = card.registerChild('.android-app-cancel-update', makeElement({ hidden: true }));
  const changeSiteBtn = card.registerChild('.android-app-change-site', makeElement());

  const banner = makeElement({ hidden: true });
  const bannerText = banner.registerChild('.android-app-banner-text', makeElement());
  const bannerProgress = banner.registerChild('.android-app-banner-progress', makeElement({ hidden: true }));
  const bannerInstallBtn = banner.registerChild('.android-app-banner-install', makeElement({ hidden: true }));
  const bannerDownloadLink = banner.registerChild('.android-app-banner-download', makeElement({ hidden: true }));
  const bannerCancelBtn = banner.registerChild('.android-app-banner-cancel', makeElement({ hidden: true }));
  const bannerDismissBtn = banner.registerChild('.android-app-banner-dismiss', makeElement());

  const downloadCard = makeElement({ hidden: true });
  downloadCard.registerChild('.android-app-hint', makeElement());

  const sessionMap = new Map();
  const windowObj = {
    LibreTVApp: libreTVApp,
    confirm: () => true,
    sessionStorage: {
      getItem: k => sessionMap.has(k) ? sessionMap.get(k) : null,
      setItem: (k, v) => sessionMap.set(k, String(v))
    },
    whenAuthReady: whenAuthReadyImpl
  };
  const sandbox = {
    window: windowObj,
    navigator: { userAgent: 'Mozilla/5.0 Android LibreTVApp/1.2.5', platform: 'Linux', maxTouchPoints: 5 },
    document: {
      readyState: 'complete',
      addEventListener() {},
      getElementById(id) {
        if (id === 'androidAppSettingsCard') return card;
        if (id === 'androidAppUpdateBanner') return banner;
        if (id === 'androidAppDownloadCard') return downloadCard;
        return null;
      }
    },
    fetch: fetchImpl || (async () => ({ ok: false, status: 404 })),
    console
  };
  return {
    sandbox,
    window: windowObj,
    sessionMap,
    els: {
      card, siteEl, verEl, updateBox, updateText, updateProgress,
      checkBtn, installBtn, downloadLink, cancelBtn, changeSiteBtn,
      banner, bannerText, bannerProgress, bannerInstallBtn, downloadBanner: bannerDownloadLink,
      bannerCancelBtn, bannerDismissBtn, downloadCard
    }
  };
}

test('v1.10.6 Android manifest, provider, updater and MainActivity wire in-app update safely', async () => {
  const [manifest, gradle, provider, updater, activity] = await Promise.all([
    read('android/app/src/main/AndroidManifest.xml'),
    read('android/app/build.gradle'),
    read('android/app/src/main/java/io/github/wxst/libretv/ApkUpdateProvider.java'),
    read('android/app/src/main/java/io/github/wxst/libretv/AppUpdater.java'),
    read('android/app/src/main/java/io/github/wxst/libretv/MainActivity.java')
  ]);

  const versionCodeMatch = gradle.match(/\bversionCode\s+(\d+)\b/);
  assert.ok(versionCodeMatch && Number(versionCodeMatch[1]) >= 10, `expected versionCode >= 10, got ${versionCodeMatch?.[1]}`);
  const versionNameMatch = gradle.match(/\bversionName\s+'(\d+)\.(\d+)\.(\d+)'/);
  assert.ok(versionNameMatch, 'expected numeric semver versionName in build.gradle');
  const [, major, minor, patch] = versionNameMatch.map(Number);
  assert.ok(
    major > 1 || (major === 1 && (minor > 2 || (minor === 2 && patch >= 5))),
    `expected versionName >= 1.2.5, got ${major}.${minor}.${patch}`
  );
  assert.match(manifest, /android\.permission\.REQUEST_INSTALL_PACKAGES/);
  assert.match(manifest, /android:name="\.ApkUpdateProvider"/);
  assert.match(manifest, /android:authorities="\$\{applicationId\}\.updateprovider"/);
  assert.match(manifest, /android:exported="false"/);
  assert.match(manifest, /android:grantUriPermissions="true"/);

  assert.match(provider, /isReadOnlyMode\(mode\)/);
  assert.match(provider, /isValidUpdatePath\(uri\.getPath\(\)\)/);
  assert.match(provider, /MODE_READ_ONLY/);

  assert.match(updater, /MAX_MANIFEST_BYTES\s*=\s*64 \* 1024/);
  assert.match(updater, /MAX_APK_BYTES\s*=\s*50L \* 1024L \* 1024L/);
  assert.match(updater, /setInstanceFollowRedirects\(false\)/);
  assert.match(updater, /isAllowedRedirect/);
  assert.match(updater, /sameSignerSets\(installedSigners, archiveSigners\)/);
  assert.match(updater, /cleanupStaleCache/);

  for (const method of ['appUpdateCapabilities', 'checkAppUpdate', 'startAppUpdate', 'cancelAppUpdate']) {
    assert.match(activity, new RegExp(`@JavascriptInterface\\s+public \\w+ ${method}\\(`));
  }
  assert.match(activity, /ACTION_MANAGE_UNKNOWN_APP_SOURCES/);
  assert.match(activity, /canRequestPackageInstalls/);
  assert.match(activity, /FLAG_GRANT_READ_URI_PERMISSION/);
  assert.match(activity, /INSTALL_PERMISSION_REQUEST\s*=\s*43/);
});

test('v1.10.6 android-app.js runs native auto-check after auth, tracks progress and dismisses per session', async () => {
  const script = await read('js/android-app.js');
  let authCallback = null;
  const calls = [];
  const nativeApp = {
    siteUrl: () => 'https://tv.example.com/',
    version: () => '1.2.5',
    changeSite: () => calls.push(['changeSite']),
    appUpdateCapabilities: () => JSON.stringify({ inAppUpdate: true, flavor: 'phone', versionCode: 10, versionName: '1.2.5' }),
    checkAppUpdate: manual => calls.push(['check', manual]),
    startAppUpdate: () => calls.push(['start']),
    cancelAppUpdate: () => calls.push(['cancel'])
  };

  const harness = createAndroidAppHarness({
    libreTVApp: nativeApp,
    whenAuthReadyImpl: fn => { authCallback = fn; }
  });
  vm.runInNewContext(script, harness.sandbox);

  assert.equal(harness.els.card.hidden, false);
  assert.equal(calls.length, 0, 'should wait for whenAuthReady before auto-check');
  assert.equal(typeof authCallback, 'function');

  authCallback();
  assert.deepEqual(calls, [['check', false]]);

  // Calling authCallback again in same session should not double-check
  authCallback();
  assert.deepEqual(calls, [['check', false]]);

  // Native reports available update -> both settings box and banner appear
  harness.window.LibreTVAppUpdate.onState({
    state: 'available',
    versionCode: 11,
    versionName: '1.2.6',
    size: 110000,
    notes: '修复问题',
    manual: false
  });
  assert.equal(harness.els.updateBox.hidden, false);
  assert.equal(harness.els.installBtn.hidden, false);
  assert.equal(harness.els.banner.hidden, false);
  assert.match(harness.els.bannerText.textContent, /1\.2\.6/);

  // Dismiss banner keeps settings card visible and hides banner for this versionCode
  harness.els.bannerDismissBtn.click();
  assert.equal(harness.els.banner.hidden, true);
  assert.equal(harness.els.updateBox.hidden, false);

  // Downloading shows progress and cancel even if banner was previously dismissed
  harness.els.installBtn.click();
  assert.deepEqual(calls[1], ['start']);
  harness.window.LibreTVAppUpdate.onState({
    state: 'downloading',
    versionCode: 11,
    versionName: '1.2.6',
    size: 110000,
    percent: 42,
    manual: true
  });
  assert.equal(harness.els.banner.hidden, false);
  assert.equal(harness.els.updateProgress.hidden, false);
  assert.equal(harness.els.updateProgress.value, 42);
  assert.equal(harness.els.cancelBtn.hidden, false);
  assert.equal(harness.els.checkBtn.disabled, true);

  harness.els.cancelBtn.click();
  assert.deepEqual(calls[2], ['cancel']);

  // Helper checks
  assert.equal(harness.window.AndroidAppHint.compareSemver('1.2.5-tv', '1.2.4'), 1);
  assert.equal(harness.window.AndroidAppHint.compareSemver('1.2.4', '1.2.4-tv'), 0);
  assert.equal(harness.window.AndroidAppHint.safeApkPath('https://evil.example/a.apk'), '');
  assert.equal(harness.window.AndroidAppHint.safeApkPath('/download/LibreTV-TV.apk'), '/download/LibreTV-TV.apk');
});

test('v1.10.6 android-app.js notifies legacy 1.2.4 shell via same-origin manifest', async () => {
  const script = await read('js/android-app.js');
  const fetchCalls = [];
  const legacyApp = {
    siteUrl: () => 'https://tv.example.com/',
    version: () => '1.2.4',
    changeSite() {}
  };
  const harness = createAndroidAppHarness({
    libreTVApp: legacyApp,
    whenAuthReadyImpl: fn => fn(),
    fetchImpl: async (url, opts) => {
      fetchCalls.push({ url, opts });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          schema: 1,
          notes: '支持应用内更新',
          phone: {
            applicationId: 'io.github.wxst.libretv',
            versionCode: 10,
            versionName: '1.2.5',
            path: '/download/LibreTV.apk',
            size: 108000,
            sha256: 'a'.repeat(64)
          }
        })
      };
    }
  });
  vm.runInNewContext(script, harness.sandbox);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, '/download/android-update.json');
  assert.equal(fetchCalls[0].opts.cache, 'no-store');
  assert.equal(harness.els.updateBox.hidden, false);
  assert.equal(harness.els.downloadLink.hidden, false);
  assert.equal(harness.els.installBtn.hidden, true);
  assert.equal(harness.els.downloadLink.getAttribute('href'), '/download/LibreTV.apk');
  assert.match(harness.els.updateText.textContent, /升级后支持应用内自动更新/);
});

test('v1.10.6 server.mjs protects /download/android-update.json under STEALTH_MODE=1', async t => {
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: '0',
      HOST: '127.0.0.1',
      PASSWORD: 'v1106-test-password',
      SESSION_SECRET: 'v1106-test-session-secret',
      COOKIE_SECURE: 'false',
      STEALTH_MODE: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });

  const port = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`server start timeout: ${out}`)), 8000);
    child.stdout.on('data', chunk => {
      out += chunk.toString();
      const match = out.match(/127\.0\.0\.1:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.stderr.on('data', chunk => { out += chunk.toString(); });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`server exited early (${code}): ${out}`));
    });
  });

  const req = (reqPath, { method = 'GET', headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });

  // Unauthenticated request returns neutral 404 + no-store
  const unauth = await req('/download/android-update.json');
  assert.equal(unauth.status, 404);
  assert.match(String(unauth.headers['cache-control'] || ''), /no-store/);

  // Login and confirm authenticated request returns 200 + private, no-store + valid JSON
  const loginBody = JSON.stringify({ password: 'v1106-test-password' });
  const login = await req('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(loginBody)) },
    body: loginBody
  });
  assert.equal(login.status, 200);
  const setCookie = [].concat(login.headers['set-cookie'] || [])[0];
  assert.ok(setCookie, 'login should set session cookie');
  const cookieHeader = setCookie.split(';')[0];

  const authed = await req('/download/android-update.json', {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(authed.status, 200);
  assert.match(String(authed.headers['cache-control'] || ''), /private,\s*no-store/);
  const manifest = JSON.parse(authed.body);
  assert.equal(manifest.schema, 1);
  assert.ok(manifest.phone.versionCode >= 10, `expected phone versionCode >= 10, got ${manifest.phone.versionCode}`);
  assert.ok(manifest.tv.versionCode >= 10, `expected tv versionCode >= 10, got ${manifest.tv.versionCode}`);
});

test('v1.10.6 sync-android-update.mjs --check passes against repository manifest', async () => {
  const { stdout } = await execFileAsync('node', ['scripts/sync-android-update.mjs', '--check'], {
    cwd: REPO_ROOT
  });
  assert.match(stdout, /Android update manifest OK:/);
});
