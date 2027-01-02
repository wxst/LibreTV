import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';

import {
  buildManifest,
  checkManifest,
  parseArgs,
  readApkManifestMetadata
} from '../scripts/sync-android-update.mjs';

const execFileAsync = promisify(execFile);
const read = rel => readFile(new URL(`../${rel}`, import.meta.url), 'utf8');
const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function makeElement(initial = {}, doc = null) {
  const listeners = new Map();
  const children = new Map();
  const classSet = new Set(initial.classes || []);
  const el = {
    id: initial.id || '',
    hidden: Boolean(initial.hidden),
    disabled: Boolean(initial.disabled),
    value: initial.value ?? 0,
    textContent: initial.textContent ?? '',
    parent: null,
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
    focus() {
      if (doc) doc.activeElement = el;
    },
    contains(target) {
      if (target === el) return true;
      for (const child of children.values()) {
        if (child.contains(target)) return true;
      }
      return false;
    },
    closest() {
      return null;
    },
    querySelector(sel) {
      return children.get(sel) || null;
    },
    registerChild(sel, child) {
      child.parent = el;
      children.set(sel, child);
      return child;
    }
  };
  return el;
}

function createHarness({
  libreTVApp,
  fetchImpl,
  whenAuthReadyImpl,
  ua = 'Mozilla/5.0 Android LibreTVApp/1.2.5',
  baseURI = '',
  locationHref = '',
  env = null,
  isStealthMode = null
} = {}) {
  const body = { id: 'body' };
  const doc = {
    readyState: 'complete',
    activeElement: body,
    body,
    baseURI,
    addEventListener() {},
    getElementById(id) {
      if (id === 'androidAppSettingsCard') return card;
      if (id === 'androidAppUpdateBanner') return banner;
      if (id === 'androidAppDownloadCard') return downloadCard;
      if (id === 'searchInput') return searchInput;
      return null;
    },
    querySelector(sel) {
      if (sel === '.lt-topbar-settings') return settingsTrigger;
      return null;
    }
  };

  const searchInput = makeElement({ id: 'searchInput' }, doc);
  const settingsTrigger = makeElement({ id: 'settingsTrigger' }, doc);

  const card = makeElement({ hidden: true, id: 'androidAppSettingsCard' }, doc);
  const siteEl = card.registerChild('.android-app-site', makeElement({}, doc));
  const verEl = card.registerChild('.android-app-version', makeElement({}, doc));
  const descEl = card.registerChild('.android-app-desc-text', makeElement({
    textContent: '播放页的「投屏」可以把视频投到同一 Wi-Fi 下的电视。'
  }, doc));
  const updateBox = card.registerChild('.android-app-update-box', makeElement({ hidden: true }, doc));
  const updateText = card.registerChild('.android-app-update-text', makeElement({}, doc));
  const updateProgress = card.registerChild('.android-app-update-progress', makeElement({ hidden: true }, doc));
  const checkBtn = card.registerChild('.android-app-check-update', makeElement({}, doc));
  const installBtn = card.registerChild('.android-app-install-update', makeElement({ hidden: true, textContent: '立即更新' }, doc));
  const downloadLink = card.registerChild('.android-app-download-update', makeElement({ hidden: true }, doc));
  const cancelBtn = card.registerChild('.android-app-cancel-update', makeElement({ hidden: true }, doc));
  const changeSiteBtn = card.registerChild('.android-app-change-site', makeElement({}, doc));

  const banner = makeElement({ hidden: true, id: 'androidAppUpdateBanner' }, doc);
  const bannerText = banner.registerChild('.android-app-banner-text', makeElement({}, doc));
  const bannerProgress = banner.registerChild('.android-app-banner-progress', makeElement({ hidden: true }, doc));
  const bannerInstallBtn = banner.registerChild('.android-app-banner-install', makeElement({ hidden: true, textContent: '立即更新' }, doc));
  const bannerDownloadLink = banner.registerChild('.android-app-banner-download', makeElement({ hidden: true }, doc));
  const bannerCancelBtn = banner.registerChild('.android-app-banner-cancel', makeElement({ hidden: true }, doc));
  const bannerDismissBtn = banner.registerChild('.android-app-banner-dismiss', makeElement({}, doc));

  const downloadCard = makeElement({ hidden: true, id: 'androidAppDownloadCard' }, doc);
  downloadCard.registerChild('.android-app-hint', makeElement({}, doc));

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
  if (env !== null) windowObj.__ENV__ = env;
  if (isStealthMode !== null) windowObj.isStealthMode = isStealthMode;
  if (locationHref) windowObj.location = { href: locationHref };

  const sandbox = {
    window: windowObj,
    URL,
    navigator: { userAgent: ua, platform: 'Linux', maxTouchPoints: 5 },
    document: doc,
    fetch: fetchImpl || (async () => ({ ok: false, status: 404 })),
    console
  };
  return {
    sandbox,
    doc,
    window: windowObj,
    sessionMap,
    els: {
      card, siteEl, verEl, descEl, updateBox, updateText, updateProgress,
      checkBtn, installBtn, downloadLink, cancelBtn, changeSiteBtn,
      banner, bannerText, bannerProgress, bannerInstallBtn, bannerDownloadLink,
      bannerCancelBtn, bannerDismissBtn, downloadCard, searchInput, settingsTrigger
    }
  };
}

function buildSyntheticAxml({ packageName, versionCode, versionName = '1.2.6', utf8 = false }) {
  const strings = [
    'http://schemas.android.com/apk/res/android',
    'versionCode',
    'versionName',
    'package',
    'manifest',
    packageName,
    versionName
  ];

  const encodedStrings = [];
  const offsets = [];
  let cursor = 0;
  for (const s of strings) {
    offsets.push(cursor);
    let entry;
    if (utf8) {
      const bytes = Buffer.from(s, 'utf8');
      entry = Buffer.concat([Buffer.from([s.length, bytes.length]), bytes, Buffer.from([0])]);
    } else {
      const bytes = Buffer.from(s, 'utf16le');
      const lenBuf = Buffer.alloc(2);
      lenBuf.writeUInt16LE(s.length, 0);
      entry = Buffer.concat([lenBuf, bytes, Buffer.from([0, 0])]);
    }
    encodedStrings.push(entry);
    cursor += entry.length;
  }
  const strData = Buffer.concat(encodedStrings);
  const padLen = (4 - (strData.length % 4)) % 4;
  const paddedStrData = Buffer.concat([strData, Buffer.alloc(padLen)]);

  const spHeaderSize = 28;
  const stringsStart = spHeaderSize + strings.length * 4;
  const spSize = stringsStart + paddedStrData.length;
  const spChunk = Buffer.alloc(spSize);
  spChunk.writeUInt16LE(0x0001, 0); // RES_STRING_POOL_TYPE
  spChunk.writeUInt16LE(spHeaderSize, 2);
  spChunk.writeUInt32LE(spSize, 4);
  spChunk.writeUInt32LE(strings.length, 8);
  spChunk.writeUInt32LE(0, 12); // styleCount
  spChunk.writeUInt32LE(utf8 ? 0x100 : 0, 16); // flags
  spChunk.writeUInt32LE(stringsStart, 20);
  spChunk.writeUInt32LE(0, 24); // stylesStart
  offsets.forEach((off, idx) => spChunk.writeUInt32LE(off, spHeaderSize + idx * 4));
  paddedStrData.copy(spChunk, stringsStart);

  // RES_XML_RESOURCE_MAP_TYPE (aligns with strings 1='versionCode', 2='versionName')
  const resMap = Buffer.alloc(8 + 3 * 4);
  resMap.writeUInt16LE(0x0180, 0);
  resMap.writeUInt16LE(8, 2);
  resMap.writeUInt32LE(resMap.length, 4);
  resMap.writeUInt32LE(0, 8);
  resMap.writeUInt32LE(0x0101021b, 12);
  resMap.writeUInt32LE(0x0101021c, 16);

  // RES_XML_START_ELEMENT_TYPE for <manifest>
  const attrCount = 3;
  const startHeaderSize = 16;
  const attrExtSize = 20;
  const attrSize = 20;
  const startChunk = Buffer.alloc(startHeaderSize + attrExtSize + attrCount * attrSize);
  startChunk.writeUInt16LE(0x0102, 0);
  startChunk.writeUInt16LE(startHeaderSize, 2);
  startChunk.writeUInt32LE(startChunk.length, 4);
  startChunk.writeUInt32LE(1, 8); // lineNumber
  startChunk.writeInt32LE(-1, 12); // comment
  // attrExt
  startChunk.writeInt32LE(-1, 16); // ns
  startChunk.writeInt32LE(4, 20); // name = 'manifest'
  startChunk.writeUInt16LE(20, 24); // attributeStart
  startChunk.writeUInt16LE(20, 26); // attributeSize
  startChunk.writeUInt16LE(attrCount, 28);

  const writeAttr = (idx, nsIdx, nameIdx, rawIdx, type, data) => {
    const off = 36 + idx * 20;
    startChunk.writeInt32LE(nsIdx, off);
    startChunk.writeInt32LE(nameIdx, off + 4);
    startChunk.writeInt32LE(rawIdx, off + 8);
    startChunk.writeUInt16LE(8, off + 12);
    startChunk.writeUInt8(0, off + 14);
    startChunk.writeUInt8(type, off + 15);
    startChunk.writeUInt32LE(data >>> 0, off + 16);
  };
  writeAttr(0, -1, 3, 5, 0x03, 5); // package
  writeAttr(1, 0, 1, -1, 0x10, versionCode); // android:versionCode
  writeAttr(2, 0, 2, 6, 0x03, 6); // android:versionName

  const totalSize = 8 + spChunk.length + resMap.length + startChunk.length;
  const header = Buffer.alloc(8);
  header.writeUInt16LE(0x0003, 0); // RES_XML_TYPE
  header.writeUInt16LE(8, 2);
  header.writeUInt32LE(totalSize, 4);
  return Buffer.concat([header, spChunk, resMap, startChunk]);
}

function buildSingleEntryZip(entryName, data, { deflate = false } = {}) {
  const nameBuf = Buffer.from(entryName, 'utf8');
  const compData = deflate ? zlib.deflateRawSync(data) : data;
  const method = deflate ? 8 : 0;

  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(method, 8);
  localHeader.writeUInt32LE(0, 14); // crc ignored by reader
  localHeader.writeUInt32LE(compData.length, 18);
  localHeader.writeUInt32LE(data.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const cdOffset = localHeader.length + compData.length;
  const sigValue = Buffer.from('test-v2-sig');
  const pairLen = 4 + sigValue.length;
  const pair = Buffer.alloc(8 + pairLen);
  pair.writeBigUInt64LE(BigInt(pairLen), 0);
  pair.writeUInt32LE(0x7109871a, 8);
  sigValue.copy(pair, 12);
  const blockBodySize = BigInt(pair.length + 24);
  const sigBlock = Buffer.alloc(8 + pair.length + 8 + 16);
  sigBlock.writeBigUInt64LE(blockBodySize, 0);
  pair.copy(sigBlock, 8);
  sigBlock.writeBigUInt64LE(blockBodySize, 8 + pair.length);
  sigBlock.write('APK Sig Block 42', 16 + pair.length, 'ascii');

  const signedCdOffset = cdOffset + sigBlock.length;
  const cdHeader = Buffer.alloc(46 + nameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(method, 10);
  cdHeader.writeUInt32LE(compData.length, 20);
  cdHeader.writeUInt32LE(data.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt32LE(0, 42); // localHeader offset
  nameBuf.copy(cdHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(signedCdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, compData, sigBlock, cdHeader, eocd]);
}

function makeTempRepo({ versionCode = 11, versionName = '1.2.6', phoneApkMeta, tvApkMeta, updatedAt = '2027-01-02' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'libretv-sync-test-'));
  fs.mkdirSync(path.join(dir, 'android/app'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'download'), { recursive: true });
  const gradle = `android {
    defaultConfig {
        applicationId 'io.github.wxst.libretv'
        versionCode ${versionCode}
        versionName '${versionName}'
    }
    productFlavors {
        tv {
            applicationIdSuffix '.tv'
            versionNameSuffix '-tv'
        }
    }
}`;
  fs.writeFileSync(path.join(dir, 'android/app/build.gradle'), gradle, 'utf8');

  const phoneBuf = buildSingleEntryZip('AndroidManifest.xml', buildSyntheticAxml(phoneApkMeta), { deflate: false });
  const tvBuf = buildSingleEntryZip('AndroidManifest.xml', buildSyntheticAxml(tvApkMeta), { deflate: true });
  fs.writeFileSync(path.join(dir, 'download/LibreTV.apk'), phoneBuf);
  fs.writeFileSync(path.join(dir, 'download/LibreTV-TV.apk'), tvBuf);

  const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
  fs.writeFileSync(path.join(dir, 'download/android-update.json'), JSON.stringify({
    schema: 1,
    updatedAt,
    notes: '测试更新',
    phone: {
      applicationId: 'io.github.wxst.libretv',
      versionCode,
      versionName,
      path: '/download/LibreTV.apk',
      size: phoneBuf.length,
      sha256: sha(phoneBuf)
    },
    tv: {
      applicationId: 'io.github.wxst.libretv.tv',
      versionCode,
      versionName: `${versionName}-tv`,
      path: '/download/LibreTV-TV.apk',
      size: tvBuf.length,
      sha256: sha(tvBuf)
    }
  }, null, 2) + '\n', 'utf8');
  return dir;
}

test('v1.10.8 legacy 1.2.3 shell hides broken download link and shows phone/TV guidance', async () => {
  const script = await read('js/android-app.js');
  const manifestData = {
    schema: 1,
    notes: '升级说明',
    phone: { versionCode: 11, versionName: '1.2.6', path: '/download/LibreTV.apk', size: 115000 },
    tv: { versionCode: 11, versionName: '1.2.6-tv', path: '/download/LibreTV-TV.apk', size: 123000 }
  };

  // Phone 1.2.3 (non-stealth)
  const phoneHarness = createHarness({
    libreTVApp: { siteUrl: () => 'https://tv.example/', version: () => '1.2.3', changeSite() {} },
    ua: 'Mozilla/5.0 Android LibreTVApp/1.2.3',
    whenAuthReadyImpl: fn => fn(),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => manifestData })
  });
  vm.runInNewContext(script, phoneHarness.sandbox);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(phoneHarness.els.downloadLink.hidden, true);
  assert.equal(phoneHarness.els.bannerDownloadLink.hidden, true);
  assert.match(phoneHarness.els.updateText.textContent, /不支持直接下载/);
  assert.match(phoneHarness.els.updateText.textContent, /系统浏览器/);

  // TV 1.2.3-tv under stealth mode
  const tvHarness = createHarness({
    libreTVApp: { siteUrl: () => 'https://tv.example/', version: () => '1.2.3-tv', changeSite() {} },
    ua: 'Mozilla/5.0 Android LibreTVApp/1.2.3 TV',
    env: { STEALTH_MODE: true },
    whenAuthReadyImpl: fn => fn(),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => manifestData })
  });
  vm.runInNewContext(script, tvHarness.sandbox);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(tvHarness.els.downloadLink.hidden, true);
  assert.equal(tvHarness.els.bannerDownloadLink.hidden, true);
  assert.match(tvHarness.els.updateText.textContent, /电视浏览器/);
  assert.match(tvHarness.els.updateText.textContent, /U 盘/);
  assert.match(tvHarness.els.updateText.textContent, /登录/);
  assert.match(tvHarness.els.descEl.textContent, /遥控器/);
  assert.doesNotMatch(tvHarness.els.descEl.textContent, /投屏/);
});

test('v1.10.8 legacy 1.2.4 shell hides blind 404 link on stealth site and supports subpath URLs', async () => {
  const script = await read('js/android-app.js');
  const fetchCalls = [];
  const manifestData = {
    schema: 1,
    phone: { versionCode: 11, versionName: '1.2.6', path: '/download/LibreTV.apk', size: 115000 },
    tv: { versionCode: 11, versionName: '1.2.6-tv', path: '/download/LibreTV-TV.apk', size: 123000 }
  };

  // Stealth via window.__ENV__.STEALTH_MODE === true
  const stealthPhone = createHarness({
    libreTVApp: { siteUrl: () => 'https://tv.example/sub/', version: () => '1.2.4', changeSite() {} },
    ua: 'Mozilla/5.0 Android LibreTVApp/1.2.4',
    baseURI: 'https://tv.example/sub/index.html',
    env: { STEALTH_MODE: true },
    whenAuthReadyImpl: fn => fn(),
    fetchImpl: async url => {
      fetchCalls.push(url);
      return { ok: true, status: 200, json: async () => manifestData };
    }
  });
  vm.runInNewContext(script, stealthPhone.sandbox);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetchCalls[0], '/sub/download/android-update.json');
  assert.equal(stealthPhone.els.downloadLink.hidden, true);
  assert.equal(stealthPhone.els.bannerDownloadLink.hidden, true);
  assert.match(stealthPhone.els.updateText.textContent, /404/);
  assert.match(stealthPhone.els.updateText.textContent, /登录/);

  // Stealth via window.isStealthMode() on TV
  const stealthTv = createHarness({
    libreTVApp: { siteUrl: () => 'https://tv.example/', version: () => '1.2.4-tv', changeSite() {} },
    ua: 'Mozilla/5.0 Android LibreTVApp/1.2.4 TV',
    isStealthMode: () => true,
    whenAuthReadyImpl: fn => fn(),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => manifestData })
  });
  vm.runInNewContext(script, stealthTv.sandbox);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stealthTv.els.downloadLink.hidden, true);
  assert.match(stealthTv.els.updateText.textContent, /U 盘/);

  // Non-stealth 1.2.4 under subpath resolves href under /sub/download/
  const subpathPublic = createHarness({
    libreTVApp: { siteUrl: () => 'https://tv.example/sub/', version: () => '1.2.4', changeSite() {} },
    ua: 'Mozilla/5.0 Android LibreTVApp/1.2.4',
    baseURI: 'https://tv.example/sub/',
    whenAuthReadyImpl: fn => fn(),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => manifestData })
  });
  vm.runInNewContext(script, subpathPublic.sandbox);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(subpathPublic.els.downloadLink.hidden, false);
  assert.equal(subpathPublic.els.downloadLink.getAttribute('href'), '/sub/download/LibreTV.apk');

  const { safeApkPath, resolveManifestUrl } = subpathPublic.window.AndroidAppHint;
  assert.equal(resolveManifestUrl(), '/sub/download/android-update.json');
  assert.equal(safeApkPath('/download/LibreTV.apk'), '/download/LibreTV.apk');
  assert.equal(safeApkPath('/sub/download/LibreTV-TV.apk'), '/sub/download/LibreTV-TV.apk');
  assert.equal(safeApkPath('/a/b/download/LibreTV.apk'), '/a/b/download/LibreTV.apk');
  for (const bad of [
    'https://evil.example/download/a.apk',
    '//evil.example/download/a.apk',
    '/sub/download/../a.apk',
    '/./download/a.apk',
    '/sub/download/a.apk?x=1',
    '/sub/download/a.apk#hash',
    '/sub/download\\a.apk',
    '/sub//download/a.apk',
    '/download/nested/a.apk'
  ]) {
    assert.equal(safeApkPath(bad), '', `expected rejected path: ${bad}`);
  }
});

test('v1.10.8 native updater handles installing, permission_required, banner error recovery, TV copy and focus transfer', async () => {
  const script = await read('js/android-app.js');
  const nativeApp = {
    siteUrl: () => 'https://tv.example/',
    version: () => '1.2.5-tv',
    changeSite() {},
    appUpdateCapabilities: () => JSON.stringify({ inAppUpdate: true, flavor: 'tv', versionCode: 10, versionName: '1.2.5-tv' }),
    checkAppUpdate() {},
    startAppUpdate() {},
    cancelAppUpdate() {}
  };
  const h = createHarness({
    libreTVApp: nativeApp,
    ua: 'Mozilla/5.0 Android LibreTVApp/1.2.5 TV',
    whenAuthReadyImpl: () => {}
  });
  vm.runInNewContext(script, h.sandbox);

  // TV description replaces cast copy
  assert.doesNotMatch(h.els.descEl.textContent, /投屏/);
  assert.match(h.els.descEl.textContent, /遥控器/);

  // Available -> focus on bannerInstallBtn -> click -> downloading moves focus to bannerCancelBtn
  h.window.LibreTVAppUpdate.onState({
    state: 'available',
    versionCode: 11,
    versionName: '1.2.6-tv',
    size: 120000,
    manual: false
  });
  h.els.bannerInstallBtn.focus();
  h.els.bannerInstallBtn.click();
  h.window.LibreTVAppUpdate.onState({
    state: 'downloading',
    versionCode: 11,
    versionName: '1.2.6-tv',
    size: 120000,
    percent: 50,
    manual: true
  });
  assert.equal(h.doc.activeElement, h.els.bannerCancelBtn);

  // permission_required disables checkBtn
  h.window.LibreTVAppUpdate.onState({
    state: 'permission_required',
    versionCode: 11,
    versionName: '1.2.6-tv',
    manual: true
  });
  assert.equal(h.els.checkBtn.disabled, true);
  assert.equal(h.els.bannerCancelBtn.hidden, false);

  // installing keeps reinstall button visible with "重新安装"
  h.window.LibreTVAppUpdate.onState({
    state: 'installing',
    versionCode: 11,
    versionName: '1.2.6-tv',
    manual: true
  });
  assert.equal(h.els.installBtn.hidden, false);
  assert.equal(h.els.installBtn.textContent, '重新安装');
  assert.equal(h.els.banner.hidden, false);
  assert.equal(h.els.bannerInstallBtn.hidden, false);
  assert.equal(h.els.bannerInstallBtn.textContent, '重新安装');
  assert.equal(h.els.bannerDismissBtn.hidden, false);

  // Error initiated from banner (even without versionName) keeps banner visible with error + retry + dismiss
  h.window.LibreTVAppUpdate.onState({
    state: 'error',
    error: '网络中断',
    manual: true
  });
  assert.equal(h.els.banner.hidden, false);
  assert.match(h.els.bannerText.textContent, /网络中断/);
  assert.equal(h.els.bannerInstallBtn.hidden, false);
  assert.equal(h.els.bannerInstallBtn.textContent, '重试更新');
  assert.equal(h.els.bannerDismissBtn.hidden, false);

  // Dismissing focused error banner moves focus to searchInput and does NOT suppress future available banner
  h.els.bannerDismissBtn.focus();
  h.els.bannerDismissBtn.click();
  assert.equal(h.els.banner.hidden, true);
  assert.equal(h.doc.activeElement, h.els.searchInput);
  assert.equal(h.sessionMap.get('libretvAppUpdateDismissedV1'), undefined);

  // Available again stays visible after dismissing error
  h.window.LibreTVAppUpdate.onState({
    state: 'available',
    versionCode: 11,
    versionName: '1.2.6-tv',
    manual: false
  });
  assert.equal(h.els.banner.hidden, false);

  // Settings card focus transfer: installBtn -> downloading -> cancelBtn -> cancelled -> installBtn
  h.els.installBtn.focus();
  h.els.installBtn.click();
  h.window.LibreTVAppUpdate.onState({
    state: 'downloading',
    versionCode: 11,
    versionName: '1.2.6-tv',
    percent: 10,
    manual: true
  });
  assert.equal(h.doc.activeElement, h.els.cancelBtn);
  h.window.LibreTVAppUpdate.onState({
    state: 'cancelled',
    versionCode: 11,
    versionName: '1.2.6-tv',
    manual: true
  });
  assert.equal(h.doc.activeElement, h.els.installBtn);
});

test('v1.10.8 theme.css, index.html, ci.yml and README.md include required guards', async () => {
  const [css, indexHtml, ciYml, readme] = await Promise.all([
    read('css/theme.css'),
    read('index.html'),
    read('.github/workflows/ci.yml'),
    read('README.md')
  ]);
  assert.match(css, /\.lt-btn\.hidden,\s*\.lt-btn\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(indexHtml, /id="androidAppSettingsCard"[\s\S]*class="android-app-version"[\s\S]*class="android-app-desc-text"/);
  const versionIdx = ciYml.indexOf('npm run version:check');
  const androidIdx = ciYml.indexOf('npm run android-update:check');
  assert.ok(versionIdx > 0 && androidIdx > versionIdx, 'ci.yml should run android-update:check after version:check');
  assert.match(readme, /npm run android-update:check/);
});

test('v1.10.8 sync-android-update.mjs validates embedded APK AXML metadata and CLI option values', async t => {
  const gradle = await read('android/app/build.gradle');
  const codeMatch = gradle.match(/\bversionCode\s+(\d+)\b/);
  const nameMatch = gradle.match(/\bversionName\s+'([^']+)'/);
  assert.ok(codeMatch && nameMatch, 'android/app/build.gradle should declare versionCode and versionName');
  const expectedCode = Number(codeMatch[1]);
  const expectedVersion = nameMatch[1];
  const manifest = JSON.parse(await read('download/android-update.json'));
  assert.equal(manifest.phone.versionCode, expectedCode);
  assert.equal(manifest.phone.versionName, expectedVersion);
  assert.equal(manifest.tv.versionCode, expectedCode);
  assert.equal(manifest.tv.versionName, `${expectedVersion}-tv`);

  // Real repository APKs (DEFLATE + UTF-16LE AXML)
  const phoneMeta = readApkManifestMetadata(path.join(REPO_ROOT, 'download/LibreTV.apk'));
  const tvMeta = readApkManifestMetadata(path.join(REPO_ROOT, 'download/LibreTV-TV.apk'));
  assert.deepEqual(phoneMeta, {
    packageName: 'io.github.wxst.libretv',
    versionCode: expectedCode,
    versionName: expectedVersion
  });
  assert.deepEqual(tvMeta, {
    packageName: 'io.github.wxst.libretv.tv',
    versionCode: expectedCode,
    versionName: `${expectedVersion}-tv`
  });

  const { stdout } = await execFileAsync('node', ['scripts/sync-android-update.mjs', '--check'], {
    cwd: REPO_ROOT
  });
  const escapedVersion = expectedVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(stdout, new RegExp(`Android update manifest OK: ${escapedVersion} \\(versionCode ${expectedCode},`));

  // Synthetic valid repo (STORE + UTF-16 phone, DEFLATE + UTF-8 TV)
  const validDir = makeTempRepo({
    versionCode: 11,
    versionName: '1.2.6',
    phoneApkMeta: { packageName: 'io.github.wxst.libretv', versionCode: 11, versionName: '1.2.6', utf8: false },
    tvApkMeta: { packageName: 'io.github.wxst.libretv.tv', versionCode: 11, versionName: '1.2.6-tv', utf8: true }
  });
  t.after(() => fs.rmSync(validDir, { recursive: true, force: true }));
  assert.equal(checkManifest(validDir).phone.versionCode, 11);

  // Mismatched versionCode (gradle bumped to 11, APK still 10) must fail both buildManifest and checkManifest
  const staleApkDir = makeTempRepo({
    versionCode: 11,
    versionName: '1.2.6',
    phoneApkMeta: { packageName: 'io.github.wxst.libretv', versionCode: 10, versionName: '1.2.5' },
    tvApkMeta: { packageName: 'io.github.wxst.libretv.tv', versionCode: 11, versionName: '1.2.6-tv' }
  });
  t.after(() => fs.rmSync(staleApkDir, { recursive: true, force: true }));
  assert.throws(() => buildManifest(staleApkDir, { notes: '', date: '2027-01-02' }), /phone APK versionCode: expected 11, got 10/);
  assert.throws(() => checkManifest(staleApkDir), /phone APK versionName: expected "1\.2\.6", got "1\.2\.5"/);

  // Mismatched package name (phone APK swapped into TV slot)
  const swappedPkgDir = makeTempRepo({
    versionCode: 11,
    versionName: '1.2.6',
    phoneApkMeta: { packageName: 'io.github.wxst.libretv', versionCode: 11, versionName: '1.2.6' },
    tvApkMeta: { packageName: 'io.github.wxst.libretv', versionCode: 11, versionName: '1.2.6-tv' }
  });
  t.after(() => fs.rmSync(swappedPkgDir, { recursive: true, force: true }));
  assert.throws(() => checkManifest(swappedPkgDir), /tv APK package: expected "io\.github\.wxst\.libretv\.tv", got "io\.github\.wxst\.libretv"/);

  // Invalid updatedAt in manifest is reported cleanly by checkManifest
  const badDateDir = makeTempRepo({
    versionCode: 11,
    versionName: '1.2.6',
    updatedAt: 'not-a-date',
    phoneApkMeta: { packageName: 'io.github.wxst.libretv', versionCode: 11, versionName: '1.2.6' },
    tvApkMeta: { packageName: 'io.github.wxst.libretv.tv', versionCode: 11, versionName: '1.2.6-tv' }
  });
  t.after(() => fs.rmSync(badDateDir, { recursive: true, force: true }));
  assert.throws(() => checkManifest(badDateDir), /Android update manifest check failed:[\s\S]*updatedAt: invalid date "not-a-date"/);

  // Missing option values
  for (const args of [['--root'], ['--root', '--check'], ['--root='], ['--notes'], ['--date'], ['--date', '--dry-run'], ['--date=']]) {
    assert.throws(() => parseArgs(args), /Missing value for --/);
  }
  assert.equal(parseArgs(['--notes', '']).notes, '');
});
