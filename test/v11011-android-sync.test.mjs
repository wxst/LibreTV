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
  buildManifest,
  checkManifest,
  inspectApkSigningBlock,
  parseAxmlManifest,
  readApkManifestMetadata
} from '../scripts/sync-android-update.mjs';

const read = rel => readFile(new URL(`../${rel}`, import.meta.url), 'utf8');

function buildAxml({
  packageName = 'io.github.wxst.libretv',
  versionCode = 11,
  versionName = '1.2.6',
  includeVersionName = true,
  rootElementName = 'manifest',
  rootNs = '',
  duplicateResourceMap = false,
  duplicateStringPool = false,
  stringsStartOverride = null,
  attrStartOverride = null
} = {}) {
  const strings = [
    'http://schemas.android.com/apk/res/android',
    'versionCode',
    'versionName',
    'package',
    rootElementName,
    packageName,
    versionName ?? ''
  ];
  if (rootNs) strings.push(rootNs);
  const rootNsIdx = rootNs ? strings.length - 1 : -1;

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
  spChunk.writeUInt32LE(0, 12);
  spChunk.writeUInt32LE(0, 16);
  spChunk.writeUInt32LE(stringsStartOverride ?? stringsStart, 20);
  spChunk.writeUInt32LE(0, 24);
  offsets.forEach((off, i) => spChunk.writeUInt32LE(off, spHeaderSize + i * 4));
  padded.copy(spChunk, stringsStart);

  const resMap = Buffer.alloc(8 + 3 * 4);
  resMap.writeUInt16LE(0x0180, 0);
  resMap.writeUInt16LE(8, 2);
  resMap.writeUInt32LE(resMap.length, 4);
  resMap.writeUInt32LE(0, 8);
  resMap.writeUInt32LE(0x0101021b, 12);
  resMap.writeUInt32LE(0x0101021c, 16);

  const attrCount = includeVersionName ? 3 : 2;
  const startHeaderSize = 16;
  const attrExtSize = 20;
  const attrSize = 20;
  const startChunk = Buffer.alloc(startHeaderSize + attrExtSize + attrCount * attrSize);
  startChunk.writeUInt16LE(0x0102, 0);
  startChunk.writeUInt16LE(startHeaderSize, 2);
  startChunk.writeUInt32LE(startChunk.length, 4);
  startChunk.writeUInt32LE(1, 8);
  startChunk.writeInt32LE(-1, 12);
  startChunk.writeInt32LE(rootNsIdx, 16);
  startChunk.writeInt32LE(4, 20);
  startChunk.writeUInt16LE(attrStartOverride ?? 20, 24);
  startChunk.writeUInt16LE(20, 26);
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
  writeAttr(0, -1, 3, 5, 0x03, 5);
  writeAttr(1, 0, 1, -1, 0x10, versionCode);
  if (includeVersionName) {
    writeAttr(2, 0, 2, 6, 0x03, 6);
  }

  const chunks = [spChunk];
  if (duplicateStringPool) chunks.push(Buffer.from(spChunk));
  chunks.push(resMap);
  if (duplicateResourceMap) chunks.push(Buffer.from(resMap));
  chunks.push(startChunk);

  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(8);
  header.writeUInt16LE(0x0003, 0);
  header.writeUInt16LE(8, 2);
  header.writeUInt32LE(8 + body.length, 4);
  return Buffer.concat([header, body]);
}

function buildApkSigningBlock(schemeIds = [0x7109871a]) {
  const pairs = schemeIds.map(id => {
    const val = Buffer.from('sig-payload');
    const pairLen = 4 + val.length;
    const p = Buffer.alloc(8 + pairLen);
    p.writeBigUInt64LE(BigInt(pairLen), 0);
    p.writeUInt32LE(id >>> 0, 8);
    val.copy(p, 12);
    return p;
  });
  const pairsBuf = Buffer.concat(pairs);
  const blockSize = BigInt(pairsBuf.length + 24);
  const out = Buffer.alloc(8 + pairsBuf.length + 8 + 16);
  out.writeBigUInt64LE(blockSize, 0);
  pairsBuf.copy(out, 8);
  out.writeBigUInt64LE(blockSize, 8 + pairsBuf.length);
  out.write('APK Sig Block 42', 16 + pairsBuf.length, 'ascii');
  return out;
}

function buildZip(entries, {
  schemeIds = [0x7109871a],
  signed = true,
  diskNumber = 0,
  zip64Locator = false
} = {}) {
  const locals = [];
  const cds = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawData = entry.data;
    const deflate = Boolean(entry.deflate);
    const method = deflate ? 8 : 0;
    const compData = deflate ? zlib.deflateRawSync(rawData) : rawData;
    const cdExtra = entry.cdExtra || Buffer.alloc(0);
    const localExtra = entry.localExtra || Buffer.alloc(0);
    const uncompSize = entry.uncompSizeOverride ?? rawData.length;
    const compSize = entry.compSizeOverride ?? compData.length;
    const localOffset = entry.localOffsetOverride ?? offset;

    const lh = Buffer.alloc(30 + nameBuf.length + localExtra.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(compSize >>> 0, 18);
    lh.writeUInt32LE(uncompSize >>> 0, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(localExtra.length, 28);
    nameBuf.copy(lh, 30);
    localExtra.copy(lh, 30 + nameBuf.length);
    locals.push(lh, compData);

    const cd = Buffer.alloc(46 + nameBuf.length + cdExtra.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(compSize >>> 0, 20);
    cd.writeUInt32LE(uncompSize >>> 0, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(cdExtra.length, 30);
    cd.writeUInt16LE(entry.diskNumberStart ?? 0, 34);
    cd.writeUInt32LE(localOffset >>> 0, 42);
    nameBuf.copy(cd, 46);
    cdExtra.copy(cd, 46 + nameBuf.length);
    cds.push(cd);

    offset += lh.length + compData.length;
  }

  const sigBlock = signed ? buildApkSigningBlock(schemeIds) : Buffer.alloc(0);
  const cdBuf = Buffer.concat(cds);
  const cdOffset = offset + sigBlock.length;
  const locatorBuf = zip64Locator ? Buffer.alloc(20) : Buffer.alloc(0);
  if (zip64Locator) {
    locatorBuf.writeUInt32LE(0x07064b50, 0);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(diskNumber, 4);
  eocd.writeUInt16LE(diskNumber, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(cdOffset + locatorBuf.length, 16);

  return Buffer.concat([...locals, sigBlock, cdBuf, locatorBuf, eocd]);
}

function makeTempRepo({
  updatedAt = '2027-01-02',
  notes = '测试发布说明',
  phoneSigned = true,
  tvSigned = true,
  phoneSchemeIds = [0x7109871a],
  tvSchemeIds = [0xf05368c0]
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'libretv-v11011-sync-'));
  fs.mkdirSync(path.join(dir, 'android/app'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'download'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'android/app/build.gradle'), `android {
    defaultConfig {
        applicationId 'io.github.wxst.libretv'
        versionCode 11
        versionName '1.2.6'
    }
    productFlavors {
        tv {
            applicationIdSuffix '.tv'
            versionNameSuffix '-tv'
        }
    }
}`, 'utf8');

  const phoneBuf = buildZip([{
    name: 'AndroidManifest.xml',
    data: buildAxml({ packageName: 'io.github.wxst.libretv', versionCode: 11, versionName: '1.2.6' })
  }], { signed: phoneSigned, schemeIds: phoneSchemeIds });
  const tvBuf = buildZip([{
    name: 'AndroidManifest.xml',
    data: buildAxml({ packageName: 'io.github.wxst.libretv.tv', versionCode: 11, versionName: '1.2.6-tv' }),
    deflate: true
  }], { signed: tvSigned, schemeIds: tvSchemeIds });

  fs.writeFileSync(path.join(dir, 'download/LibreTV.apk'), phoneBuf);
  fs.writeFileSync(path.join(dir, 'download/LibreTV-TV.apk'), tvBuf);

  const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
  fs.writeFileSync(path.join(dir, 'download/android-update.json'), JSON.stringify({
    schema: 1,
    updatedAt,
    notes,
    phone: {
      applicationId: 'io.github.wxst.libretv',
      versionCode: 11,
      versionName: '1.2.6',
      path: '/download/LibreTV.apk',
      size: phoneBuf.length,
      sha256: sha(phoneBuf)
    },
    tv: {
      applicationId: 'io.github.wxst.libretv.tv',
      versionCode: 11,
      versionName: '1.2.6-tv',
      path: '/download/LibreTV-TV.apk',
      size: tvBuf.length,
      sha256: sha(tvBuf)
    }
  }, null, 2) + '\n', 'utf8');
  return dir;
}

test('v1.10.11 ZIP validation rejects ZIP64, multi-disk, duplicate manifest, out-of-bounds, and size mismatches', t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libretv-zip-neg-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const writeAndRead = (name, buf) => {
    const p = path.join(tmpDir, name);
    fs.writeFileSync(p, buf);
    return readApkManifestMetadata(p);
  };
  const validAxml = buildAxml();

  // Duplicate AndroidManifest.xml
  assert.throws(() => writeAndRead('dup.apk', buildZip([
    { name: 'AndroidManifest.xml', data: validAxml },
    { name: 'AndroidManifest.xml', data: validAxml }
  ])), /Duplicate AndroidManifest\.xml/);

  // Multi-disk EOCD
  assert.throws(() => writeAndRead('multidisk.apk', buildZip([
    { name: 'AndroidManifest.xml', data: validAxml }
  ], { diskNumber: 1 })), /multi-disk/i);

  // Per-entry ZIP64 extra field (0x0001)
  const zip64Extra = Buffer.alloc(12);
  zip64Extra.writeUInt16LE(0x0001, 0);
  zip64Extra.writeUInt16LE(8, 2);
  assert.throws(() => writeAndRead('zip64-entry.apk', buildZip([
    { name: 'AndroidManifest.xml', data: validAxml, cdExtra: zip64Extra }
  ])), /ZIP64/i);

  // ZIP64 EOCD locator
  assert.throws(() => writeAndRead('zip64-locator.apk', buildZip([
    { name: 'AndroidManifest.xml', data: validAxml }
  ], { zip64Locator: true })), /ZIP64/i);

  // Uncompressed STORE size mismatch
  assert.throws(() => writeAndRead('store-mismatch.apk', buildZip([
    { name: 'AndroidManifest.xml', data: validAxml, uncompSizeOverride: validAxml.length + 5 }
  ])), /uncompressed length/i);

  // Inflated DEFLATE size mismatch
  assert.throws(() => writeAndRead('inflate-mismatch.apk', buildZip([
    { name: 'AndroidManifest.xml', data: validAxml, deflate: true, uncompSizeOverride: validAxml.length + 7 }
  ])), /Inflated size mismatch/i);

  // Local offset out of bounds into central directory
  assert.throws(() => writeAndRead('bad-offset.apk', buildZip([
    { name: 'AndroidManifest.xml', data: validAxml, localOffsetOverride: 99999 }
  ])), /Invalid local file header/);
});

test('v1.10.11 AXML validation rejects bad bounds, duplicate pools/maps, wrong root, and missing versionName', () => {
  // stringsStart overlapping offset table
  assert.throws(
    () => parseAxmlManifest(buildAxml({ stringsStartOverride: 28 }), 'bad-strings-start'),
    /string pool bounds/i
  );

  // attrStart overlapping element header (< 20)
  assert.throws(
    () => parseAxmlManifest(buildAxml({ attrStartOverride: 8 }), 'bad-attr-start'),
    /manifest attributes/i
  );

  // Duplicate string pool
  assert.throws(
    () => parseAxmlManifest(buildAxml({ duplicateStringPool: true }), 'dup-sp'),
    /Duplicate AXML string pool/i
  );

  // Duplicate resource map
  assert.throws(
    () => parseAxmlManifest(buildAxml({ duplicateResourceMap: true }), 'dup-rm'),
    /Duplicate AXML resource map/i
  );

  // Wrong root element
  assert.throws(
    () => parseAxmlManifest(buildAxml({ rootElementName: 'application' }), 'wrong-root'),
    /Invalid AXML root element/i
  );

  // Root element with namespace
  assert.throws(
    () => parseAxmlManifest(buildAxml({ rootNs: 'http://example.com/ns' }), 'ns-root'),
    /Invalid AXML root element/i
  );

  // Missing versionName
  assert.throws(
    () => parseAxmlManifest(buildAxml({ includeVersionName: false }), 'no-vername'),
    /versionName/i
  );
});

test('v1.10.11 manifest check enforces real calendar date, notes type/length, and APK Signing Block v2/v3', t => {
  // Valid v2 + v3 signed repo passes
  const okDir = makeTempRepo({ phoneSchemeIds: [0x7109871a], tvSchemeIds: [0xf05368c0] });
  t.after(() => fs.rmSync(okDir, { recursive: true, force: true }));
  assert.equal(checkManifest(okDir).phone.versionCode, 11);

  // Real signing block inspector distinguishes v2/v3 and rejects missing/unknown
  const v2Buf = buildZip([{ name: 'AndroidManifest.xml', data: buildAxml() }], { schemeIds: [0x7109871a] });
  assert.equal(inspectApkSigningBlock(v2Buf).hasV2, true);
  const v3Buf = buildZip([{ name: 'AndroidManifest.xml', data: buildAxml() }], { schemeIds: [0xf05368c0] });
  assert.equal(inspectApkSigningBlock(v3Buf).hasV3, true);
  const unknownIdBuf = buildZip([{ name: 'AndroidManifest.xml', data: buildAxml() }], { schemeIds: [0x12345678] });
  assert.throws(() => inspectApkSigningBlock(unknownIdBuf), /v2\/v3/i);

  // Unsigned APK fails buildManifest/checkManifest
  const unsignedDir = makeTempRepo({ phoneSigned: false });
  t.after(() => fs.rmSync(unsignedDir, { recursive: true, force: true }));
  assert.throws(() => checkManifest(unsignedDir), /Signing Block/i);

  // Invalid calendar date (2027-02-30) fails
  const badDateDir = makeTempRepo({ updatedAt: '2027-02-30' });
  t.after(() => fs.rmSync(badDateDir, { recursive: true, force: true }));
  assert.throws(() => checkManifest(badDateDir), /updatedAt: invalid date "2027-02-30"/);
  assert.throws(() => buildManifest(okDir, { notes: '', date: '2026-02-29' }), /Invalid --date "2026-02-29"/);

  // Non-string notes and oversized notes fail
  const badNotesTypeDir = makeTempRepo({ notes: 12345 });
  t.after(() => fs.rmSync(badNotesTypeDir, { recursive: true, force: true }));
  assert.throws(() => checkManifest(badNotesTypeDir), /notes: expected string/);

  const longNotesDir = makeTempRepo({ notes: 'a'.repeat(501) });
  t.after(() => fs.rmSync(longNotesDir, { recursive: true, force: true }));
  assert.throws(() => checkManifest(longNotesDir), /notes: exceeds max length 500/);
});

test('v1.10.11 android-app.js protects TV focus from landing on destructive changeSite button during check', async () => {
  const script = await read('js/android-app.js');

  function makeEl(initial = {}, doc = null) {
    const listeners = new Map();
    const children = new Map();
    const classSet = new Set();
    const el = {
      id: initial.id || '',
      hidden: Boolean(initial.hidden),
      disabled: Boolean(initial.disabled),
      textContent: initial.textContent || '',
      attrs: { ...(initial.attrs || {}) },
      classList: {
        add: c => classSet.add(c),
        remove: c => classSet.delete(c),
        contains: c => classSet.has(c)
      },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      click() {
        for (const fn of listeners.get('click') || []) fn({ preventDefault() {} });
      },
      focus() { if (doc) doc.activeElement = el; },
      contains(target) {
        if (target === el) return true;
        for (const ch of children.values()) {
          if (ch.contains(target)) return true;
        }
        return false;
      },
      closest() { return null; },
      querySelector(sel) { return children.get(sel) || null; },
      register(sel, child) { children.set(sel, child); return child; }
    };
    return el;
  }

  const doc = {
    readyState: 'complete',
    activeElement: null,
    baseURI: 'https://tv.example/sub/index.html',
    addEventListener() {},
    getElementById(id) {
      if (id === 'androidAppSettingsCard') return card;
      if (id === 'androidAppUpdateBanner') return banner;
      if (id === 'androidAppDownloadCard') return downloadCard;
      return null;
    },
    querySelector() { return null; }
  };

  const card = makeEl({ id: 'androidAppSettingsCard', hidden: true }, doc);
  card.register('.android-app-site', makeEl({}, doc));
  card.register('.android-app-version', makeEl({}, doc));
  card.register('.android-app-desc-text', makeEl({}, doc));
  const updateBox = card.register('.android-app-update-box', makeEl({ hidden: true }, doc));
  card.register('.android-app-update-text', makeEl({}, doc));
  card.register('.android-app-update-progress', makeEl({ hidden: true }, doc));
  const checkBtn = card.register('.android-app-check-update', makeEl({}, doc));
  const installBtn = card.register('.android-app-install-update', makeEl({ hidden: true }, doc));
  card.register('.android-app-download-update', makeEl({ hidden: true }, doc));
  card.register('.android-app-cancel-update', makeEl({ hidden: true }, doc));
  const changeSiteBtn = card.register('.android-app-change-site', makeEl({}, doc));

  const banner = makeEl({ id: 'androidAppUpdateBanner', hidden: true }, doc);
  banner.register('.android-app-banner-text', makeEl({}, doc));
  banner.register('.android-app-banner-progress', makeEl({ hidden: true }, doc));
  banner.register('.android-app-banner-install', makeEl({ hidden: true }, doc));
  banner.register('.android-app-banner-download', makeEl({ hidden: true }, doc));
  banner.register('.android-app-banner-cancel', makeEl({ hidden: true }, doc));
  banner.register('.android-app-banner-dismiss', makeEl({}, doc));

  const downloadCard = makeEl({ id: 'androidAppDownloadCard', hidden: true }, doc);
  downloadCard.register('.android-app-hint', makeEl({}, doc));

  const windowObj = {
    LibreTVApp: {
      siteUrl: () => 'https://tv.example/sub/',
      version: () => '1.2.6-tv',
      changeSite() {},
      appUpdateCapabilities: () => JSON.stringify({ inAppUpdate: true, flavor: 'tv', versionCode: 11, versionName: '1.2.6-tv' }),
      checkAppUpdate() {},
      startAppUpdate() {},
      cancelAppUpdate() {}
    },
    confirm: () => true,
    sessionStorage: { getItem: () => null, setItem() {} },
    whenAuthReady() {}
  };

  vm.runInNewContext(script, {
    window: windowObj,
    URL,
    navigator: { userAgent: 'Mozilla/5.0 Android TV LibreTVApp/1.2.6', platform: 'Linux', maxTouchPoints: 0 },
    document: doc,
    fetch: async () => ({ ok: false, status: 404 }),
    console
  });

  // Focus checkBtn -> click -> checking disables checkBtn
  checkBtn.focus();
  checkBtn.click();
  windowObj.LibreTVAppUpdate.onState({
    state: 'checking',
    manual: true
  });

  assert.equal(checkBtn.disabled, true);
  assert.notEqual(doc.activeElement, changeSiteBtn, 'focus must NEVER jump to destructive changeSite button');
  assert.equal(doc.activeElement, updateBox, 'focus should park safely on update status container');
  assert.equal(updateBox.getAttribute('tabindex'), '-1');

  // When check finishes with up_to_date and checkBtn re-enables, focus restores to checkBtn
  windowObj.LibreTVAppUpdate.onState({
    state: 'up_to_date',
    currentVersionName: '1.2.6-tv',
    manual: true
  });
  assert.equal(checkBtn.disabled, false);
  assert.equal(doc.activeElement, checkBtn, 'focus should restore to checkBtn once re-enabled');

  // Also test relative download/*.apk support and subpath download link resolution preserved from #397
  assert.equal(windowObj.AndroidAppHint.safeApkPath('download/LibreTV-TV.apk'), 'download/LibreTV-TV.apk');
  assert.equal(windowObj.AndroidAppHint.resolveApkHref('download/LibreTV-TV.apk'), '/sub/download/LibreTV-TV.apk');
  assert.equal(windowObj.AndroidAppHint.resolveApkHref('/download/LibreTV.apk'), '/sub/download/LibreTV.apk');

  // When checking transitions to available with installBtn visible, checkBtn still restores cleanly
  checkBtn.focus();
  checkBtn.click();
  windowObj.LibreTVAppUpdate.onState({ state: 'checking', manual: true });
  assert.notEqual(doc.activeElement, changeSiteBtn);
  windowObj.LibreTVAppUpdate.onState({ state: 'available', versionCode: 12, versionName: '1.2.7-tv', manual: true });
  assert.equal(installBtn.hidden, false);
  assert.equal(doc.activeElement, checkBtn);
});
