#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..');
const MANIFEST_REL = 'download/android-update.json';
const GRADLE_REL = 'android/app/build.gradle';
const PHONE_APK_REL = 'download/LibreTV.apk';
const TV_APK_REL = 'download/LibreTV-TV.apk';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const ZIP_LOCAL_FILE_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EXTRA_FIELD_ID = 0x0001;
const APK_SIG_BLOCK_MAGIC = 'APK Sig Block 42';
const APK_SIG_SCHEME_V2_ID = 0x7109871a;
const APK_SIG_SCHEME_V3_ID = 0xf05368c0;
const APK_SIG_SCHEME_V31_ID = 0x1b93ad61;
const AXML_FILE_TYPE = 0x0003;
const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_RESOURCE_MAP_TYPE = 0x0180;
const RES_XML_START_ELEMENT_TYPE = 0x0102;
const ATTR_TYPE_STRING = 0x03;
const ATTR_TYPE_INT_DEC = 0x10;
const ATTR_TYPE_INT_HEX = 0x11;
const ANDROID_NS_URI = 'http://schemas.android.com/apk/res/android';
const RES_ID_VERSION_CODE = 0x0101021b;
const RES_ID_VERSION_NAME = 0x0101021c;
const MAX_MANIFEST_XML_BYTES = 4 * 1024 * 1024;
export const MAX_APK_BYTES = 50 * 1024 * 1024;
export const MAX_NOTES_LENGTH = 500;

function isValidCalendarDate(dateStr) {
  if (typeof dateStr !== 'string' || !DATE_RE.test(dateStr)) return false;
  const [year, month, day] = dateStr.split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function formatUtcDate(now = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}`;
}

function readRequiredOptionValue(argv, index, flag, { allowEmpty = false, rejectFlag = false } = {}) {
  if (index + 1 >= argv.length) {
    throw new Error(`Missing value for ${flag}`);
  }
  const value = argv[index + 1];
  if (rejectFlag && value.startsWith('-')) {
    throw new Error(`Missing value for ${flag}`);
  }
  if (!allowEmpty && String(value).trim() === '') {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

export function parseArgs(argv) {
  const opts = {
    check: false,
    dryRun: false,
    root: DEFAULT_ROOT,
    notes: null,
    date: null,
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') opts.check = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--root') {
      opts.root = path.resolve(readRequiredOptionValue(argv, i, '--root', { rejectFlag: true }));
      i++;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (!value.trim()) throw new Error('Missing value for --root');
      opts.root = path.resolve(value);
    } else if (arg === '--notes') {
      opts.notes = String(readRequiredOptionValue(argv, i, '--notes', { allowEmpty: true }));
      i++;
    } else if (arg.startsWith('--notes=')) {
      opts.notes = arg.slice('--notes='.length);
    } else if (arg === '--date') {
      opts.date = String(readRequiredOptionValue(argv, i, '--date', { rejectFlag: true }));
      i++;
    } else if (arg.startsWith('--date=')) {
      const value = arg.slice('--date='.length);
      if (!value.trim()) throw new Error('Missing value for --date');
      opts.date = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function readGradleMetadata(root) {
  const gradle = fs.readFileSync(path.join(root, GRADLE_REL), 'utf8');
  const appId = gradle.match(/\bapplicationId\s+'([^']+)'/)?.[1];
  const versionCodeRaw = gradle.match(/\bversionCode\s+(\d+)\b/)?.[1];
  const versionName = gradle.match(/\bversionName\s+'([^']+)'/)?.[1];
  const tvAppIdSuffix = gradle.match(/\bapplicationIdSuffix\s+'([^']+)'/)?.[1] || '.tv';
  const tvVersionSuffix = gradle.match(/\bversionNameSuffix\s+'([^']+)'/)?.[1] || '-tv';
  if (!appId || !versionCodeRaw || !versionName) {
    throw new Error(`Could not parse applicationId/versionCode/versionName from ${GRADLE_REL}`);
  }
  const versionCode = Number(versionCodeRaw);
  if (!Number.isSafeInteger(versionCode) || versionCode <= 0) {
    throw new Error(`Invalid versionCode in ${GRADLE_REL}: ${versionCodeRaw}`);
  }
  return {
    phoneAppId: appId,
    tvAppId: `${appId}${tvAppIdSuffix}`,
    versionCode,
    phoneVersionName: versionName,
    tvVersionName: `${versionName}${tvVersionSuffix}`
  };
}

function hasZip64ExtraField(buf, start, end) {
  let pos = start;
  while (pos + 4 <= end) {
    const headerId = buf.readUInt16LE(pos);
    const dataSize = buf.readUInt16LE(pos + 2);
    if (headerId === ZIP64_EXTRA_FIELD_ID) return true;
    const next = pos + 4 + dataSize;
    if (next > end) break;
    pos = next;
  }
  return false;
}

function findZipEocdAndCd(buf, sourceLabel) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error(`Invalid APK/ZIP file (${sourceLabel}): too small`);
  }
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) !== ZIP_EOCD_SIG) continue;
    const commentLen = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLen === buf.length) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error(`Invalid APK/ZIP file (${sourceLabel}): EOCD record not found`);
  }
  if (eocdOffset >= 20 && buf.readUInt32LE(eocdOffset - 20) === ZIP64_EOCD_LOCATOR_SIG) {
    throw new Error(`Unsupported ZIP64 APK (${sourceLabel})`);
  }
  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const cdDiskEntries = buf.readUInt16LE(eocdOffset + 8);
  const cdCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error(`Unsupported ZIP64 APK (${sourceLabel})`);
  }
  if (diskNumber !== 0 || cdStartDisk !== 0 || cdDiskEntries !== cdCount) {
    throw new Error(`Unsupported multi-disk APK/ZIP (${sourceLabel})`);
  }
  const cdEnd = cdOffset + cdSize;
  if (!Number.isSafeInteger(cdEnd) || cdEnd > eocdOffset) {
    throw new Error(`Corrupt APK/ZIP central directory (${sourceLabel})`);
  }
  return { eocdOffset, cdCount, cdSize, cdOffset, cdEnd };
}

export function inspectApkSigningBlock(buf, sourceLabel = 'APK', zipInfo = null) {
  const { cdOffset } = zipInfo ?? findZipEocdAndCd(buf, sourceLabel);
  if (cdOffset < 32) {
    throw new Error(`Missing APK Signing Block v2/v3 (${sourceLabel})`);
  }
  const magic = buf.subarray(cdOffset - 16, cdOffset).toString('ascii');
  if (magic !== APK_SIG_BLOCK_MAGIC) {
    throw new Error(`Missing APK Signing Block v2/v3 (${sourceLabel})`);
  }
  const sizeFooter = buf.readBigUInt64LE(cdOffset - 24);
  if (sizeFooter < 24n || sizeFooter > BigInt(cdOffset - 8)) {
    throw new Error(`Invalid APK Signing Block size (${sourceLabel})`);
  }
  const blockStart = cdOffset - 8 - Number(sizeFooter);
  if (!Number.isSafeInteger(blockStart) || blockStart < 0) {
    throw new Error(`Invalid APK Signing Block offset (${sourceLabel})`);
  }
  const sizeHeader = buf.readBigUInt64LE(blockStart);
  if (sizeHeader !== sizeFooter) {
    throw new Error(`Mismatched APK Signing Block header/footer size (${sourceLabel})`);
  }
  const pairsEnd = cdOffset - 24;
  let pos = blockStart + 8;
  const schemeIds = [];
  let hasV2 = false;
  let hasV3 = false;
  while (pos < pairsEnd) {
    if (pos + 12 > pairsEnd) {
      throw new Error(`Truncated APK Signing Block entry (${sourceLabel})`);
    }
    const pairLenBig = buf.readBigUInt64LE(pos);
    if (pairLenBig < 4n || pairLenBig > BigInt(pairsEnd - (pos + 8))) {
      throw new Error(`Corrupt APK Signing Block entry length (${sourceLabel})`);
    }
    const pairLen = Number(pairLenBig);
    const id = buf.readUInt32LE(pos + 8);
    schemeIds.push(id);
    if (id === APK_SIG_SCHEME_V2_ID) hasV2 = true;
    if (id === APK_SIG_SCHEME_V3_ID || id === APK_SIG_SCHEME_V31_ID) hasV3 = true;
    pos += 8 + pairLen;
  }
  if (pos !== pairsEnd) {
    throw new Error(`Corrupt APK Signing Block structure (${sourceLabel})`);
  }
  if (!hasV2 && !hasV3) {
    throw new Error(`Missing APK Signature Scheme v2/v3 block (${sourceLabel})`);
  }
  return { hasV2, hasV3, schemeIds };
}

function extractZipEntry(buf, targetName, sourceLabel, zipInfo = null) {
  const { cdCount, cdOffset, cdEnd } = zipInfo ?? findZipEocdAndCd(buf, sourceLabel);

  let pos = cdOffset;
  let matched = null;
  for (let i = 0; i < cdCount; i++) {
    if (pos + 46 > cdEnd || buf.readUInt32LE(pos) !== ZIP_CENTRAL_DIR_SIG) {
      throw new Error(`Corrupt APK/ZIP central directory entry (${sourceLabel})`);
    }
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const diskNumberStart = buf.readUInt16LE(pos + 34);
    const localOffset = buf.readUInt32LE(pos + 42);
    const entryEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > cdEnd) {
      throw new Error(`Truncated APK/ZIP central directory entry (${sourceLabel})`);
    }
    if (diskNumberStart !== 0) {
      throw new Error(`Unsupported multi-disk APK/ZIP entry (${sourceLabel})`);
    }
    const extraStart = pos + 46 + nameLen;
    const extraEnd = extraStart + extraLen;
    if (
      compSize === 0xffffffff ||
      uncompSize === 0xffffffff ||
      localOffset === 0xffffffff ||
      diskNumberStart === 0xffff ||
      hasZip64ExtraField(buf, extraStart, extraEnd)
    ) {
      throw new Error(`Unsupported ZIP64 entry in APK (${sourceLabel})`);
    }
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (name === targetName) {
      if (matched !== null) {
        throw new Error(`Duplicate ${targetName} in APK (${sourceLabel})`);
      }
      matched = { method, compSize, uncompSize, localOffset };
    }
    pos = entryEnd;
  }
  if (pos !== cdEnd) {
    throw new Error(`Corrupt APK/ZIP central directory length (${sourceLabel})`);
  }
  if (!matched) {
    throw new Error(`Missing ${targetName} in APK (${sourceLabel})`);
  }

  const { method, compSize, uncompSize, localOffset } = matched;
  if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== ZIP_LOCAL_FILE_SIG) {
    throw new Error(`Invalid local file header for ${targetName} (${sourceLabel})`);
  }
  const localNameLen = buf.readUInt16LE(localOffset + 26);
  const localExtraLen = buf.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + localNameLen + localExtraLen;
  if (!Number.isSafeInteger(dataStart) || dataStart > cdOffset) {
    throw new Error(`Invalid local file header bounds for ${targetName} (${sourceLabel})`);
  }
  const localName = buf.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString('utf8');
  if (localName !== targetName) {
    throw new Error(`Mismatched local file header name for ${targetName} (${sourceLabel})`);
  }
  if (hasZip64ExtraField(buf, localOffset + 30 + localNameLen, dataStart)) {
    throw new Error(`Unsupported ZIP64 local entry for ${targetName} (${sourceLabel})`);
  }
  const dataEnd = dataStart + compSize;
  if (!Number.isSafeInteger(dataEnd) || dataEnd > cdOffset) {
    throw new Error(`Truncated or out-of-bounds entry data for ${targetName} (${sourceLabel})`);
  }
  const raw = buf.subarray(dataStart, dataEnd);
  if (method === 0) {
    if (compSize !== uncompSize || raw.length !== uncompSize) {
      throw new Error(`Invalid uncompressed length for ${targetName} (${sourceLabel})`);
    }
    if (uncompSize > MAX_MANIFEST_XML_BYTES) {
      throw new Error(`${targetName} exceeds size limit (${sourceLabel})`);
    }
    return raw;
  }
  if (method === 8) {
    if (uncompSize > MAX_MANIFEST_XML_BYTES) {
      throw new Error(`${targetName} exceeds size limit (${sourceLabel})`);
    }
    const inflated = zlib.inflateRawSync(raw, { maxOutputLength: MAX_MANIFEST_XML_BYTES });
    if (inflated.length !== uncompSize) {
      throw new Error(`Inflated size mismatch for ${targetName} (${sourceLabel}): expected ${uncompSize}, got ${inflated.length}`);
    }
    return inflated;
  }
  throw new Error(`Unsupported ZIP compression method ${method} for ${targetName} (${sourceLabel})`);
}

function readStringPool(xml, offset, chunkHeaderSize, chunkSize, sourceLabel) {
  if (chunkHeaderSize < 28) {
    throw new Error(`Invalid AXML string pool header (${sourceLabel})`);
  }
  const chunkEnd = offset + chunkSize;
  const stringCount = xml.readUInt32LE(offset + 8);
  const flags = xml.readUInt32LE(offset + 16);
  const stringsStart = xml.readUInt32LE(offset + 20);
  const offsetsEnd = offset + chunkHeaderSize + stringCount * 4;
  if (offsetsEnd > chunkEnd || stringsStart < chunkHeaderSize + stringCount * 4 || stringsStart > chunkSize) {
    throw new Error(`Corrupt AXML string pool bounds (${sourceLabel})`);
  }
  const isUtf8 = (flags & 0x100) !== 0;
  const stringsBase = offset + stringsStart;
  const strings = new Array(stringCount);

  for (let i = 0; i < stringCount; i++) {
    let p = stringsBase + xml.readUInt32LE(offset + chunkHeaderSize + i * 4);
    if (p >= chunkEnd) {
      throw new Error(`AXML string offset out of bounds (${sourceLabel})`);
    }
    if (isUtf8) {
      // UTF-16 character length (1 or 2 bytes)
      if (p >= chunkEnd) throw new Error(`Truncated AXML UTF-8 length (${sourceLabel})`);
      p += (xml[p] & 0x80) !== 0 ? 2 : 1;
      // UTF-8 byte length (1 or 2 bytes)
      if (p >= chunkEnd) throw new Error(`Truncated AXML UTF-8 byte length (${sourceLabel})`);
      let byteLen = xml[p++];
      if ((byteLen & 0x80) !== 0) {
        if (p >= chunkEnd) throw new Error(`Truncated AXML UTF-8 byte length (${sourceLabel})`);
        byteLen = ((byteLen & 0x7f) << 8) | xml[p++];
      }
      if (p + byteLen > chunkEnd) {
        throw new Error(`Truncated AXML UTF-8 string (${sourceLabel})`);
      }
      strings[i] = xml.subarray(p, p + byteLen).toString('utf8');
    } else {
      if (p + 2 > chunkEnd) throw new Error(`Truncated AXML UTF-16 length (${sourceLabel})`);
      let charLen = xml.readUInt16LE(p);
      p += 2;
      if ((charLen & 0x8000) !== 0) {
        if (p + 2 > chunkEnd) throw new Error(`Truncated AXML UTF-16 length (${sourceLabel})`);
        charLen = ((charLen & 0x7fff) << 16) | xml.readUInt16LE(p);
        p += 2;
      }
      const byteLen = charLen * 2;
      if (p + byteLen > chunkEnd) {
        throw new Error(`Truncated AXML UTF-16 string (${sourceLabel})`);
      }
      strings[i] = xml.subarray(p, p + byteLen).toString('utf16le');
    }
  }
  return strings;
}

export function parseAxmlManifest(xml, sourceLabel = 'AndroidManifest.xml') {
  if (!Buffer.isBuffer(xml) || xml.length < 8) {
    throw new Error(`Invalid AXML buffer (${sourceLabel})`);
  }
  const fileType = xml.readUInt16LE(0);
  const fileHeaderSize = xml.readUInt16LE(2);
  const fileSize = xml.readUInt32LE(4);
  if (fileType !== AXML_FILE_TYPE || fileHeaderSize < 8 || fileSize < fileHeaderSize || fileSize > xml.length) {
    throw new Error(`Invalid AXML header (${sourceLabel})`);
  }

  let strings = null;
  let resourceIds = [];
  let hasResourceMap = false;
  let seenRootElement = false;
  let packageName = '';
  let versionCode = null;
  let versionName = null;

  let offset = fileHeaderSize;
  while (offset + 8 <= fileSize) {
    const chunkType = xml.readUInt16LE(offset);
    const chunkHeaderSize = xml.readUInt16LE(offset + 2);
    const chunkSize = xml.readUInt32LE(offset + 4);
    if (chunkHeaderSize < 8 || chunkSize < chunkHeaderSize || offset + chunkSize > fileSize) {
      throw new Error(`Corrupt AXML chunk at offset ${offset} (${sourceLabel})`);
    }

    if (chunkType === RES_STRING_POOL_TYPE) {
      if (strings !== null) {
        throw new Error(`Duplicate AXML string pool (${sourceLabel})`);
      }
      strings = readStringPool(xml, offset, chunkHeaderSize, chunkSize, sourceLabel);
    } else if (chunkType === RES_XML_RESOURCE_MAP_TYPE) {
      if (hasResourceMap) {
        throw new Error(`Duplicate AXML resource map (${sourceLabel})`);
      }
      hasResourceMap = true;
      const count = Math.floor((chunkSize - chunkHeaderSize) / 4);
      resourceIds = new Array(count);
      for (let i = 0; i < count; i++) {
        resourceIds[i] = xml.readUInt32LE(offset + chunkHeaderSize + i * 4);
      }
    } else if (chunkType === RES_XML_START_ELEMENT_TYPE) {
      if (!strings) {
        throw new Error(`AXML start element encountered before string pool (${sourceLabel})`);
      }
      if (chunkHeaderSize < 16 || chunkSize < chunkHeaderSize + 20) {
        throw new Error(`Invalid AXML start element (${sourceLabel})`);
      }
      const attrExt = offset + chunkHeaderSize;
      const elemNsIdx = xml.readInt32LE(attrExt);
      const nameIdx = xml.readInt32LE(attrExt + 4);
      const elemNs = elemNsIdx >= 0 && elemNsIdx < strings.length ? strings[elemNsIdx] : '';
      const elemName = nameIdx >= 0 && nameIdx < strings.length ? strings[nameIdx] : '';
      if (!seenRootElement) {
        seenRootElement = true;
        if (elemName !== 'manifest' || elemNs !== '') {
          throw new Error(`Invalid AXML root element <${elemNs ? `${elemNs}:` : ''}${elemName}> (expected <manifest>) (${sourceLabel})`);
        }
        const attrStart = xml.readUInt16LE(attrExt + 8);
        const attrSize = xml.readUInt16LE(attrExt + 10);
        const attrCount = xml.readUInt16LE(attrExt + 12);
        const attrsStartOffset = attrExt + attrStart;
        const attrsEnd = attrsStartOffset + attrCount * attrSize;
        if (attrStart < 20 || attrSize < 20 || attrsStartOffset > offset + chunkSize || attrsEnd > offset + chunkSize) {
          throw new Error(`Corrupt AXML manifest attributes (${sourceLabel})`);
        }
        for (let i = 0; i < attrCount; i++) {
          const aOff = attrsStartOffset + i * attrSize;
          const nsIdx = xml.readInt32LE(aOff);
          const attrNameIdx = xml.readInt32LE(aOff + 4);
          const rawValueIdx = xml.readInt32LE(aOff + 8);
          const dataType = xml.readUInt8(aOff + 15);
          const data = xml.readUInt32LE(aOff + 16);
          const ns = nsIdx >= 0 && nsIdx < strings.length ? strings[nsIdx] : '';
          const attrName = attrNameIdx >= 0 && attrNameIdx < strings.length ? strings[attrNameIdx] : '';
          const resId = attrNameIdx >= 0 && attrNameIdx < resourceIds.length ? resourceIds[attrNameIdx] : 0;

          const stringVal = () => {
            if (dataType === ATTR_TYPE_STRING && data < strings.length) return strings[data];
            if (rawValueIdx >= 0 && rawValueIdx < strings.length) return strings[rawValueIdx];
            return null;
          };

          if (attrName === 'package' && !ns) {
            packageName = String(stringVal() || '').trim();
          } else if (resId === RES_ID_VERSION_CODE || (ns === ANDROID_NS_URI && attrName === 'versionCode')) {
            if (dataType === ATTR_TYPE_INT_DEC || dataType === ATTR_TYPE_INT_HEX) {
              versionCode = data | 0;
            } else {
              const raw = stringVal();
              if (raw && /^\d+$/.test(raw.trim())) versionCode = Number(raw.trim());
            }
          } else if (resId === RES_ID_VERSION_NAME || (ns === ANDROID_NS_URI && attrName === 'versionName')) {
            const val = stringVal();
            if (val !== null) versionName = String(val);
          }
        }
        break;
      }
    }

    offset += chunkSize;
  }

  if (!seenRootElement) {
    throw new Error(`Missing root <manifest> element in ${sourceLabel}`);
  }
  if (!packageName) {
    throw new Error(`Could not read manifest package from ${sourceLabel}`);
  }
  if (!Number.isSafeInteger(versionCode) || versionCode <= 0) {
    throw new Error(`Could not read valid android:versionCode from ${sourceLabel}: ${versionCode}`);
  }
  if (versionName === null || versionName.trim() === '') {
    throw new Error(`Could not read valid android:versionName from ${sourceLabel}`);
  }
  return { packageName, versionCode, versionName };
}

function readBoundedApkFile(apkPath, label = 'APK') {
  const stat = fs.statSync(apkPath);
  if (!stat.isFile()) {
    throw new Error(`${label} is not a regular file: ${apkPath}`);
  }
  if (stat.size <= 0 || stat.size > MAX_APK_BYTES) {
    throw new Error(`${label} size out of bounds (${stat.size} B, max ${MAX_APK_BYTES} B)`);
  }
  const buf = fs.readFileSync(apkPath);
  if (buf.length <= 0 || buf.length > MAX_APK_BYTES) {
    throw new Error(`${label} size out of bounds (${buf.length} B, max ${MAX_APK_BYTES} B)`);
  }
  return buf;
}

function loadApk(apkPath, label = 'APK') {
  const buf = readBoundedApkFile(apkPath, label);
  const zipInfo = findZipEocdAndCd(buf, apkPath);
  const xml = extractZipEntry(buf, 'AndroidManifest.xml', apkPath, zipInfo);
  const manifest = parseAxmlManifest(xml, apkPath);
  return { apkPath, label, buf, zipInfo, manifest };
}

export function inspectApk(apkPath, label = 'APK') {
  const loaded = loadApk(apkPath, label);
  const signing = inspectApkSigningBlock(loaded.buf, apkPath, loaded.zipInfo);
  return {
    manifest: loaded.manifest,
    signing,
    size: loaded.buf.length,
    sha256: crypto.createHash('sha256').update(loaded.buf).digest('hex')
  };
}

export function readApkManifestMetadata(apkPath) {
  return loadApk(apkPath, apkPath).manifest;
}

function validateApkMetadata(apkMeta, expected, label) {
  const errors = [];
  if (apkMeta.packageName !== expected.applicationId) {
    errors.push(`${label} APK package: expected ${JSON.stringify(expected.applicationId)}, got ${JSON.stringify(apkMeta.packageName)}`);
  }
  if (apkMeta.versionCode !== expected.versionCode) {
    errors.push(`${label} APK versionCode: expected ${JSON.stringify(expected.versionCode)}, got ${JSON.stringify(apkMeta.versionCode)}`);
  }
  if (apkMeta.versionName !== expected.versionName) {
    errors.push(`${label} APK versionName: expected ${JSON.stringify(expected.versionName)}, got ${JSON.stringify(apkMeta.versionName)}`);
  }
  return errors;
}

export function buildManifest(root, { notes, date }) {
  const updatedAt = date || formatUtcDate();
  if (!isValidCalendarDate(updatedAt)) {
    throw new Error(`Invalid --date "${updatedAt}" (expected real YYYY-MM-DD calendar date)`);
  }
  const normalizedNotes = typeof notes === 'string' ? notes.trim() : '';
  if (normalizedNotes.length > MAX_NOTES_LENGTH) {
    throw new Error(`Invalid notes length: ${normalizedNotes.length} (max ${MAX_NOTES_LENGTH})`);
  }
  const meta = readGradleMetadata(root);
  const phoneApkPath = path.join(root, PHONE_APK_REL);
  const tvApkPath = path.join(root, TV_APK_REL);
  const phoneApk = loadApk(phoneApkPath, 'phone APK');
  const tvApk = loadApk(tvApkPath, 'tv APK');
  const apkErrors = [
    ...validateApkMetadata(phoneApk.manifest, {
      applicationId: meta.phoneAppId,
      versionCode: meta.versionCode,
      versionName: meta.phoneVersionName
    }, 'phone'),
    ...validateApkMetadata(tvApk.manifest, {
      applicationId: meta.tvAppId,
      versionCode: meta.versionCode,
      versionName: meta.tvVersionName
    }, 'tv')
  ];
  if (apkErrors.length > 0) {
    throw new Error(`APK embedded manifest mismatch (rebuild APKs to match ${GRADLE_REL}):\n- ${apkErrors.join('\n- ')}`);
  }
  inspectApkSigningBlock(phoneApk.buf, phoneApkPath, phoneApk.zipInfo);
  inspectApkSigningBlock(tvApk.buf, tvApkPath, tvApk.zipInfo);
  const phoneDigest = {
    size: phoneApk.buf.length,
    sha256: crypto.createHash('sha256').update(phoneApk.buf).digest('hex')
  };
  const tvDigest = {
    size: tvApk.buf.length,
    sha256: crypto.createHash('sha256').update(tvApk.buf).digest('hex')
  };
  return {
    schema: 1,
    updatedAt,
    notes: normalizedNotes,
    phone: {
      applicationId: meta.phoneAppId,
      versionCode: meta.versionCode,
      versionName: meta.phoneVersionName,
      path: `/${PHONE_APK_REL}`,
      size: phoneDigest.size,
      sha256: phoneDigest.sha256
    },
    tv: {
      applicationId: meta.tvAppId,
      versionCode: meta.versionCode,
      versionName: meta.tvVersionName,
      path: `/${TV_APK_REL}`,
      size: tvDigest.size,
      sha256: tvDigest.sha256
    }
  };
}

export function checkManifest(root) {
  const manifestPath = path.join(root, MANIFEST_REL);
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing ${MANIFEST_REL}`);
  }
  const actual = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const errors = [];
  if (actual.schema !== 1) errors.push(`schema: expected 1, got ${actual.schema}`);
  const actualDate = actual.updatedAt;
  const hasValidDate = isValidCalendarDate(actualDate);
  if (!hasValidDate) {
    errors.push(`updatedAt: invalid date "${actual.updatedAt}"`);
  }
  let hasValidNotes = true;
  if (actual.notes !== undefined && typeof actual.notes !== 'string') {
    errors.push(`notes: expected string, got ${typeof actual.notes}`);
    hasValidNotes = false;
  } else if (typeof actual.notes === 'string' && actual.notes.length > MAX_NOTES_LENGTH) {
    errors.push(`notes: exceeds max length ${MAX_NOTES_LENGTH}`);
    hasValidNotes = false;
  }
  const expected = buildManifest(root, {
    notes: hasValidNotes && typeof actual.notes === 'string' ? actual.notes : '',
    date: hasValidDate ? actualDate : formatUtcDate()
  });
  for (const flavor of ['phone', 'tv']) {
    const a = actual[flavor];
    const e = expected[flavor];
    if (!a || typeof a !== 'object') {
      errors.push(`${flavor}: missing entry`);
      continue;
    }
    for (const key of ['applicationId', 'versionCode', 'versionName', 'path', 'size', 'sha256']) {
      if (a[key] !== e[key]) {
        errors.push(`${flavor}.${key}: expected ${JSON.stringify(e[key])}, got ${JSON.stringify(a[key])}`);
      }
    }
  }
  if (errors.length > 0) {
    throw new Error(`Android update manifest check failed:\n- ${errors.join('\n- ')}`);
  }
  return expected;
}

function printUsage() {
  process.stdout.write([
    'Usage:',
    '  node scripts/sync-android-update.mjs --check [--root <dir>]',
    '  node scripts/sync-android-update.mjs [--notes "<text>"] [--date YYYY-MM-DD] [--dry-run] [--root <dir>]',
    ''
  ].join('\n'));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }
  if (opts.check) {
    const ok = checkManifest(opts.root);
    process.stdout.write(
      `Android update manifest OK: ${ok.phone.versionName} (versionCode ${ok.phone.versionCode}, phone ${ok.phone.size} B, tv ${ok.tv.size} B)\n`
    );
    return;
  }
  const existingPath = path.join(opts.root, MANIFEST_REL);
  let fallbackNotes = '';
  if (opts.notes === null && fs.existsSync(existingPath)) {
    try {
      fallbackNotes = String(JSON.parse(fs.readFileSync(existingPath, 'utf8')).notes || '');
    } catch { /* ignore */ }
  }
  const manifest = buildManifest(opts.root, {
    notes: opts.notes === null ? fallbackNotes : opts.notes,
    date: opts.date
  });
  const output = `${JSON.stringify(manifest, null, 2)}\n`;
  if (opts.dryRun) {
    process.stdout.write(output);
    return;
  }
  fs.writeFileSync(existingPath, output, 'utf8');
  process.stdout.write(
    `Updated ${MANIFEST_REL}: ${manifest.phone.versionName} (versionCode ${manifest.phone.versionCode}, phone ${manifest.phone.size} B, tv ${manifest.tv.size} B)\n`
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
