#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..');
const MANIFEST_REL = 'download/android-update.json';
const GRADLE_REL = 'android/app/build.gradle';
const PHONE_APK_REL = 'download/LibreTV.apk';
const TV_APK_REL = 'download/LibreTV-TV.apk';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function formatUtcDate(now = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}`;
}

function parseArgs(argv) {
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
    else if (arg === '--root') opts.root = path.resolve(argv[++i] || '');
    else if (arg.startsWith('--root=')) opts.root = path.resolve(arg.slice('--root='.length));
    else if (arg === '--notes') opts.notes = String(argv[++i] ?? '');
    else if (arg.startsWith('--notes=')) opts.notes = arg.slice('--notes='.length);
    else if (arg === '--date') opts.date = String(argv[++i] ?? '');
    else if (arg.startsWith('--date=')) opts.date = arg.slice('--date='.length);
    else throw new Error(`Unknown option: ${arg}`);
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

function digestFile(absPath) {
  const buf = fs.readFileSync(absPath);
  return {
    size: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex')
  };
}

function buildManifest(root, { notes, date }) {
  const meta = readGradleMetadata(root);
  const phoneDigest = digestFile(path.join(root, PHONE_APK_REL));
  const tvDigest = digestFile(path.join(root, TV_APK_REL));
  const updatedAt = date || formatUtcDate();
  if (!DATE_RE.test(updatedAt)) {
    throw new Error(`Invalid --date "${updatedAt}" (expected YYYY-MM-DD)`);
  }
  return {
    schema: 1,
    updatedAt,
    notes: String(notes ?? '').trim(),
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

function checkManifest(root) {
  const manifestPath = path.join(root, MANIFEST_REL);
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing ${MANIFEST_REL}`);
  }
  const actual = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const expected = buildManifest(root, { notes: actual.notes, date: actual.updatedAt });
  const errors = [];
  if (actual.schema !== 1) errors.push(`schema: expected 1, got ${actual.schema}`);
  if (!DATE_RE.test(String(actual.updatedAt || ''))) {
    errors.push(`updatedAt: invalid date "${actual.updatedAt}"`);
  }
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

main();
