import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';

import {
  MAX_APK_BYTES,
  MAX_NOTES_LENGTH,
  buildManifest,
  checkManifest,
  inspectApk,
  readApkManifestMetadata
} from '../scripts/sync-android-update.mjs';

const read = rel => readFile(new URL(`../${rel}`, import.meta.url), 'utf8');

function buildAxml({
  packageName = 'io.github.wxst.libretv',
  versionCode = 12,
  versionName = '1.2.7'
} = {}) {
  const strings = [
    'http://schemas.android.com/apk/res/android',
    'versionCode',
    'versionName',
    'package',
    'manifest',
    packageName,
    versionName
  ];
  const encoded = [];
  const offsets = [];
  let cursor = 0;
  for (const s of strings) {
    offsets.push(cursor);
    const bytes = Buffer.from(s, 'utf16le');
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16LE(s.length, 0);
    const entry = Buffer.concat([lenBuf, bytes, Buffer.from([0, 0])]);
    encoded.push(entry);
    cursor += entry.length;
  }
  const strData = Buffer.concat(encoded);
  const pad = Buffer.alloc((4 - (strData.length % 4)) % 4);
  const padded = Buffer.concat([strData, pad]);

  const spHeaderSize = 28;
  const stringsStart = spHeaderSize + strings.length * 4;
  const spSize = stringsStart + padded.length;
  const spChunk = Buffer.alloc(spSize);
  spChunk.writeUInt16LE(0x0001, 0);
  spChunk.writeUInt16LE(spHeaderSize, 2);
  spChunk.writeUInt32LE(spSize, 4);
  spChunk.writeUInt32LE(strings.length, 8);
  spChunk.writeUInt32LE(stringsStart, 20);
  offsets.forEach((off, i) => spChunk.writeUInt32LE(off, spHeaderSize + i * 4));
  padded.copy(spChunk, stringsStart);

  const resMap = Buffer.alloc(20);
  resMap.writeUInt16LE(0x0180, 0);
  resMap.writeUInt16LE(8, 2);
  resMap.writeUInt32LE(resMap.length, 4);
  resMap.writeUInt32LE(0x0101021b, 12);
  resMap.writeUInt32LE(0x0101021c, 16);

  const startChunk = Buffer.alloc(96);
  startChunk.writeUInt16LE(0x0102, 0);
  startChunk.writeUInt16LE(16, 2);
  startChunk.writeUInt32LE(startChunk.length, 4);
  startChunk.writeUInt32LE(1, 8);
  startChunk.writeInt32LE(-1, 12);
  startChunk.writeInt32LE(-1, 16);
  startChunk.writeInt32LE(4, 20);
  startChunk.writeUInt16LE(20, 24);
  startChunk.writeUInt16LE(20, 26);
  startChunk.writeUInt16LE(3, 28);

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
  writeAttr(0, -1, 3, 5, 0x03, 5);
  writeAttr(1, 0, 1, -1, 0x10, versionCode);
  writeAttr(2, 0, 2, 6, 0x03, 6);

  const body = Buffer.concat([spChunk, resMap, startChunk]);
  const header = Buffer.alloc(8);
  header.writeUInt16LE(0x0003, 0);
  header.writeUInt16LE(8, 2);
  header.writeUInt32LE(8 + body.length, 4);
  return Buffer.concat([header, body]);
}

function buildSignedApk(axml, { schemeId = 0x7109871a, deflate = false } = {}) {
  const nameBuf = Buffer.from('AndroidManifest.xml', 'utf8');
  const compData = deflate ? zlib.deflateRawSync(axml) : axml;
  const method = deflate ? 8 : 0;

  const lh = Buffer.alloc(30 + nameBuf.length);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(20, 4);
  lh.writeUInt16LE(method, 8);
  lh.writeUInt32LE(compData.length, 18);
  lh.writeUInt32LE(axml.length, 22);
  lh.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(lh, 30);

  const sigVal = Buffer.from('sig-v2-payload');
  const pairLen = 4 + sigVal.length;
  const pair = Buffer.alloc(8 + pairLen);
  pair.writeBigUInt64LE(BigInt(pairLen), 0);
  pair.writeUInt32LE(schemeId >>> 0, 8);
  sigVal.copy(pair, 12);
  const blockSize = BigInt(pair.length + 24);
  const sigBlock = Buffer.alloc(8 + pair.length + 8 + 16);
  sigBlock.writeBigUInt64LE(blockSize, 0);
  pair.copy(sigBlock, 8);
  sigBlock.writeBigUInt64LE(blockSize, 8 + pair.length);
  sigBlock.write('APK Sig Block 42', 16 + pair.length, 'ascii');

  const cdOffset = lh.length + compData.length + sigBlock.length;
  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(method, 10);
  cd.writeUInt32LE(compData.length, 20);
  cd.writeUInt32LE(axml.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42);
  nameBuf.copy(cd, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([lh, compData, sigBlock, cd, eocd]);
}

function makeTempRepo({ notes = '测试发布说明', updatedAt = '2027-01-02' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'libretv-v11014-sync-'));
  fs.mkdirSync(path.join(dir, 'android/app'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'download'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'android/app/build.gradle'), `android {
    defaultConfig {
        applicationId 'io.github.wxst.libretv'
        versionCode 12
        versionName '1.2.7'
    }
    productFlavors {
        tv {
            applicationIdSuffix '.tv'
            versionNameSuffix '-tv'
        }
    }
}`, 'utf8');

  const phoneBuf = buildSignedApk(buildAxml({ packageName: 'io.github.wxst.libretv', versionCode: 12, versionName: '1.2.7' }));
  const tvBuf = buildSignedApk(buildAxml({ packageName: 'io.github.wxst.libretv.tv', versionCode: 12, versionName: '1.2.7-tv' }), { deflate: true });
  const phonePath = path.join(dir, 'download/LibreTV.apk');
  const tvPath = path.join(dir, 'download/LibreTV-TV.apk');
  fs.writeFileSync(phonePath, phoneBuf);
  fs.writeFileSync(tvPath, tvBuf);

  const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
  fs.writeFileSync(path.join(dir, 'download/android-update.json'), JSON.stringify({
    schema: 1,
    updatedAt,
    notes,
    phone: {
      applicationId: 'io.github.wxst.libretv',
      versionCode: 12,
      versionName: '1.2.7',
      path: '/download/LibreTV.apk',
      size: phoneBuf.length,
      sha256: sha(phoneBuf)
    },
    tv: {
      applicationId: 'io.github.wxst.libretv.tv',
      versionCode: 12,
      versionName: '1.2.7-tv',
      path: '/download/LibreTV-TV.apk',
      size: tvBuf.length,
      sha256: sha(tvBuf)
    }
  }, null, 2) + '\n', 'utf8');
  return { dir, phonePath, tvPath, phoneBuf, tvBuf };
}

test('v1.10.14 sync-android-update.mjs enforces MAX_APK_BYTES via statSync before readFileSync', t => {
  assert.equal(MAX_NOTES_LENGTH, 500);
  const { dir, phonePath } = makeTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const origStatSync = fs.statSync;
  const origReadFileSync = fs.readFileSync;
  const apkReadCalls = [];

  t.mock.method(fs, 'statSync', (target, ...rest) => {
    if (path.resolve(String(target)) === path.resolve(phonePath)) {
      return { isFile: () => true, size: MAX_APK_BYTES + 1 };
    }
    return origStatSync.call(fs, target, ...rest);
  });
  t.mock.method(fs, 'readFileSync', (target, ...rest) => {
    if (typeof target === 'string' && target.endsWith('.apk')) {
      apkReadCalls.push(path.resolve(target));
    }
    return origReadFileSync.call(fs, target, ...rest);
  });

  assert.throws(() => buildManifest(dir, { notes: '', date: '2027-01-02' }), /phone APK size out of bounds/);
  assert.throws(() => readApkManifestMetadata(phonePath), /size out of bounds/);
  assert.throws(() => inspectApk(phonePath, 'phone APK'), /size out of bounds/);
  assert.equal(apkReadCalls.length, 0, 'oversized APKs must be rejected before readFileSync buffers them');
});

test('v1.10.14 sync-android-update.mjs rejects empty APK via statSync and reads each APK once in single pass', async t => {
  const { dir, phonePath, tvPath, phoneBuf, tvBuf } = makeTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const origReadFileSync = fs.readFileSync;
  const readsByApk = new Map();
  t.mock.method(fs, 'readFileSync', (target, ...rest) => {
    if (typeof target === 'string' && target.endsWith('.apk')) {
      const resolved = path.resolve(target);
      readsByApk.set(resolved, (readsByApk.get(resolved) || 0) + 1);
    }
    return origReadFileSync.call(fs, target, ...rest);
  });

  const manifest = buildManifest(dir, { notes: 'a'.repeat(500), date: '2027-01-02' });
  assert.equal(readsByApk.get(path.resolve(phonePath)), 1, 'phone APK should be read exactly once');
  assert.equal(readsByApk.get(path.resolve(tvPath)), 1, 'tv APK should be read exactly once');
  assert.equal(manifest.phone.size, phoneBuf.length);
  assert.equal(manifest.tv.size, tvBuf.length);
  assert.equal(manifest.phone.sha256, crypto.createHash('sha256').update(phoneBuf).digest('hex'));
  assert.equal(manifest.tv.sha256, crypto.createHash('sha256').update(tvBuf).digest('hex'));

  // Structural check: loadApk runs findZipEocdAndCd once and reuses zipInfo across extractZipEntry and inspectApkSigningBlock
  const src = await read('scripts/sync-android-update.mjs');
  assert.match(src, /function loadApk\([\s\S]*const zipInfo = findZipEocdAndCd\(buf, apkPath\);[\s\S]*extractZipEntry\(buf, 'AndroidManifest\.xml', apkPath, zipInfo\)/);
  assert.match(src, /inspectApkSigningBlock\(phoneApk\.buf, phoneApkPath, phoneApk\.zipInfo\)/);
  assert.match(src, /inspectApkSigningBlock\(tvApk\.buf, tvApkPath, tvApk\.zipInfo\)/);

  // Empty APK file rejected via statSync without buffering
  const emptyPath = path.join(dir, 'download/empty.apk');
  fs.writeFileSync(emptyPath, Buffer.alloc(0));
  assert.throws(() => inspectApk(emptyPath, 'empty APK'), /empty APK size out of bounds/);
  assert.equal(readsByApk.get(path.resolve(emptyPath)) || 0, 0);
});

test('v1.10.14 sync-android-update.mjs aligns MAX_NOTES_LENGTH=500 with Android AppUpdater', t => {
  const okDir = makeTempRepo({ notes: 'x'.repeat(500) }).dir;
  const badDir = makeTempRepo({ notes: 'x'.repeat(501) }).dir;
  t.after(() => fs.rmSync(okDir, { recursive: true, force: true }));
  t.after(() => fs.rmSync(badDir, { recursive: true, force: true }));

  assert.equal(checkManifest(okDir).notes.length, 500);
  assert.throws(
    () => buildManifest(okDir, { notes: 'x'.repeat(501), date: '2027-01-02' }),
    /Invalid notes length: 501 \(max 500\)/
  );
  assert.throws(
    () => checkManifest(badDir),
    /notes: exceeds max length 500/
  );
});

function createDomHarness({ withCreateElement = true, confirmImpl } = {}) {
  const elementsById = new Map();

  function makeNode(tag = 'div', initial = {}) {
    const listeners = new Map();
    const children = [];
    const selectorMap = new Map();
    const classSet = new Set();
    const attrs = { ...(initial.attrs || {}) };
    const node = {
      tagName: tag.toUpperCase(),
      id: initial.id || '',
      type: '',
      tabIndex: 0,
      hidden: Boolean(initial.hidden),
      disabled: Boolean(initial.disabled),
      textContent: initial.textContent || '',
      className: '',
      style: {},
      parentNode: null,
      children,
      isConnected: Boolean(initial.isConnected),
      classList: {
        add: c => classSet.add(c),
        remove: c => classSet.delete(c),
        contains: c => classSet.has(c)
      },
      setAttribute(k, v) {
        attrs[k] = String(v);
        if (k === 'id') {
          this.id = String(v);
          elementsById.set(this.id, this);
        }
      },
      getAttribute(k) { return attrs[k] ?? null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        const ev = {
          target: node,
          defaultPrevented: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this.stopped = true; },
          stopImmediatePropagation() { this.stoppedImmediate = true; },
          ...event
        };
        for (const fn of listeners.get(type) || []) {
          fn(ev);
          if (ev.stoppedImmediate) break;
        }
        return ev;
      },
      click() { return this.dispatch('click'); },
      focus() { doc.activeElement = node; },
      appendChild(child) {
        child.parentNode = node;
        child.isConnected = true;
        children.push(child);
        if (child.id) elementsById.set(child.id, child);
        return child;
      },
      removeChild(child) {
        const idx = children.indexOf(child);
        if (idx >= 0) children.splice(idx, 1);
        child.parentNode = null;
        child.isConnected = false;
        if (child.id && elementsById.get(child.id) === child) elementsById.delete(child.id);
        return child;
      },
      remove() {
        if (this.parentNode) this.parentNode.removeChild(this);
      },
      contains(target) {
        if (target === node) return true;
        return children.some(ch => ch.contains(target));
      },
      closest() { return null; },
      querySelector(sel) {
        if (selectorMap.has(sel)) return selectorMap.get(sel);
        if (sel.startsWith('#')) {
          const targetId = sel.slice(1);
          const walk = n => {
            if (n.id === targetId) return n;
            for (const ch of n.children) {
              const found = walk(ch);
              if (found) return found;
            }
            return null;
          };
          return walk(node);
        }
        return null;
      },
      register(sel, child) {
        selectorMap.set(sel, child);
        this.appendChild(child);
        return child;
      }
    };
    if (node.id) elementsById.set(node.id, node);
    return node;
  }

  const body = makeNode('body', { id: 'body', isConnected: true });
  const doc = {
    readyState: 'complete',
    activeElement: body,
    body: withCreateElement ? body : null,
    baseURI: 'https://tv.example/index.html',
    addEventListener() {},
    getElementById: id => elementsById.get(id) || null,
    querySelector: () => null
  };
  if (withCreateElement) {
    doc.createElement = tag => makeNode(tag);
  }

  const card = makeNode('div', { id: 'androidAppSettingsCard', hidden: true, isConnected: true });
  card.register('.android-app-site', makeNode('span'));
  card.register('.android-app-version', makeNode('span'));
  card.register('.android-app-desc-text', makeNode('span'));
  card.register('.android-app-update-box', makeNode('div', { hidden: true }));
  card.register('.android-app-update-text', makeNode('p'));
  card.register('.android-app-update-progress', makeNode('progress', { hidden: true }));
  card.register('.android-app-check-update', makeNode('button'));
  card.register('.android-app-install-update', makeNode('button', { hidden: true }));
  card.register('.android-app-download-update', makeNode('a', { hidden: true }));
  card.register('.android-app-cancel-update', makeNode('button', { hidden: true }));
  const changeSiteBtn = card.register('.android-app-change-site', makeNode('button'));

  const changeSiteCalls = [];
  const windowObj = {
    LibreTVApp: {
      siteUrl: () => 'https://tv.example/',
      version: () => '1.2.7',
      changeSite: () => changeSiteCalls.push(1)
    },
    confirm: confirmImpl || (() => { throw new Error('window.confirm must not be called'); }),
    sessionStorage: { getItem: () => null, setItem() {} },
    whenAuthReady() {}
  };

  return { doc, body, card, changeSiteBtn, windowObj, changeSiteCalls };
}

test('v1.10.14 android-app.js changeSite opens styled accessible modal with Escape, Tab trap, and focus restore', async () => {
  const script = await read('js/android-app.js');
  const h = createDomHarness({ withCreateElement: true });

  vm.runInNewContext(script, {
    window: h.windowObj,
    URL,
    navigator: { userAgent: 'Mozilla/5.0 Android TV LibreTVApp/1.2.7', platform: 'Linux', maxTouchPoints: 0 },
    document: h.doc,
    fetch: async () => ({ ok: false, status: 404 }),
    console
  });

  // 1. Open modal -> no window.confirm, proper dialog ARIA & safe initial focus on Cancel
  h.changeSiteBtn.focus();
  h.changeSiteBtn.click();
  const modal = h.doc.getElementById('messageBoxModal');
  assert.ok(modal, 'confirmation modal should be mounted');
  assert.equal(modal.getAttribute('role'), 'dialog');
  assert.equal(modal.getAttribute('aria-modal'), 'true');
  assert.equal(modal.getAttribute('aria-labelledby'), 'androidChangeSiteTitle');
  assert.equal(modal.getAttribute('aria-describedby'), 'androidChangeSiteDesc');
  assert.equal(modal.getAttribute('tabindex'), '-1');
  const closeBtn = h.doc.getElementById('closeBoxModal');
  const cancelBtn = h.doc.getElementById('cancelBoxModal');
  const confirmBtn = h.doc.getElementById('confirmBoxModal');
  assert.ok(closeBtn && cancelBtn && confirmBtn);
  assert.equal(h.doc.activeElement, cancelBtn, 'initial focus should land safely on Cancel');
  assert.equal(h.changeSiteCalls.length, 0);

  // 2. Tab / Shift+Tab wraps cleanly across TV-focusable buttons
  modal.dispatch('keydown', { key: 'Tab' });
  assert.equal(h.doc.activeElement, confirmBtn);
  modal.dispatch('keydown', { key: 'Tab' });
  assert.equal(h.doc.activeElement, closeBtn);
  modal.dispatch('keydown', { key: 'Tab', shiftKey: true });
  assert.equal(h.doc.activeElement, confirmBtn);

  // 3. Cancel closes modal and restores focus to triggering button
  cancelBtn.click();
  assert.equal(h.doc.getElementById('messageBoxModal'), null);
  assert.equal(h.doc.activeElement, h.changeSiteBtn);
  assert.equal(h.changeSiteCalls.length, 0);

  // 4. Escape cancels and restores focus
  h.changeSiteBtn.click();
  const modal2 = h.doc.getElementById('messageBoxModal');
  assert.ok(modal2);
  const escEvent = modal2.dispatch('keydown', { key: 'Escape' });
  assert.equal(escEvent.defaultPrevented, true);
  assert.equal(h.doc.getElementById('messageBoxModal'), null);
  assert.equal(h.doc.activeElement, h.changeSiteBtn);
  assert.equal(h.changeSiteCalls.length, 0);

  // 5. Backdrop click cancels and restores focus
  h.changeSiteBtn.click();
  const modal3 = h.doc.getElementById('messageBoxModal');
  modal3.dispatch('click', { target: modal3 });
  assert.equal(h.doc.getElementById('messageBoxModal'), null);
  assert.equal(h.doc.activeElement, h.changeSiteBtn);
  assert.equal(h.changeSiteCalls.length, 0);

  // 6. Close button cancels and restores focus
  h.changeSiteBtn.click();
  h.doc.getElementById('closeBoxModal').click();
  assert.equal(h.doc.getElementById('messageBoxModal'), null);
  assert.equal(h.doc.activeElement, h.changeSiteBtn);
  assert.equal(h.changeSiteCalls.length, 0);

  // 7. Confirm closes modal and calls app.changeSite()
  h.changeSiteBtn.click();
  h.doc.getElementById('confirmBoxModal').click();
  assert.equal(h.doc.getElementById('messageBoxModal'), null);
  assert.equal(h.changeSiteCalls.length, 1);
});

test('v1.10.14 android-app.js changeSite falls back gracefully to window.confirm when DOM lacks createElement', async () => {
  const script = await read('js/android-app.js');
  let confirmCalls = 0;
  const h = createDomHarness({
    withCreateElement: false,
    confirmImpl: msg => {
      confirmCalls++;
      assert.match(msg, /更换网站地址/);
      return true;
    }
  });

  vm.runInNewContext(script, {
    window: h.windowObj,
    URL,
    navigator: { userAgent: 'Mozilla/5.0 Android LibreTVApp/1.2.7', platform: 'Linux', maxTouchPoints: 5 },
    document: h.doc,
    fetch: async () => ({ ok: false, status: 404 }),
    console
  });

  h.changeSiteBtn.click();
  assert.equal(confirmCalls, 1);
  assert.equal(h.changeSiteCalls.length, 1);
});
