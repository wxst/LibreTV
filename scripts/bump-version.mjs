#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..');

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const BUILD_RE = /^\d{12}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONFIG_VERSION_RE = /(\bversion:\s*')([^']+)(')/;
const SW_VERSION_RE = /(const\s+APP_VERSION\s*=\s*')([^']+)(';)/;
const CHANGELOG_HEADING_RE = /^##\s+(\S+)\s+-\s+(\S+)\s*$/m;

function formatUtcBuild(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    String(now.getUTCFullYear()) +
    pad(now.getUTCMonth() + 1) +
    pad(now.getUTCDate()) +
    pad(now.getUTCHours()) +
    pad(now.getUTCMinutes())
  );
}

function formatUtcDate(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}`;
}

function isValidUtcBuild(value) {
  if (!BUILD_RE.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const hour = Number(value.slice(8, 10));
  const minute = Number(value.slice(10, 12));
  const d = new Date(Date.UTC(year, month - 1, day, hour, minute));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day &&
    d.getUTCHours() === hour &&
    d.getUTCMinutes() === minute
  );
}

function isValidCalendarDate(value) {
  if (!DATE_RE.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function printUsage(stream = process.stdout) {
  stream.write(
    [
      'Usage:',
      '  node scripts/bump-version.mjs --check [--root <dir>]',
      '  node scripts/bump-version.mjs <semver> [YYYYMMDDHHmm] [--dry-run] [--scaffold-changelog] [--date YYYY-MM-DD] [--root <dir>]',
      '',
      'Options:',
      '  --check               Verify version metadata consistency across all 6 release files',
      '  --dry-run             Print planned changes without writing any files',
      '  --scaffold-changelog  Insert a changelog section template if missing for <semver>',
      '  --date YYYY-MM-DD     Override UTC date used for changelog heading/scaffold',
      '  --root <dir>          Repository root directory (defaults to repo root)',
      '  -h, --help            Show this help message',
      '',
      'Note: After changing Android APKs, also run "npm run android-update:check".',
      '',
    ].join('\n')
  );
}

function parseArgs(argv) {
  const opts = {
    check: false,
    dryRun: false,
    scaffoldChangelog: false,
    date: null,
    root: DEFAULT_ROOT,
    help: false,
    positionals: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      opts.check = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--scaffold-changelog') {
      opts.scaffoldChangelog = true;
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--root') {
      const next = argv[i + 1];
      if (!next) throw new Error('Missing value for --root');
      opts.root = path.resolve(next);
      i += 1;
    } else if (arg.startsWith('--root=')) {
      opts.root = path.resolve(arg.slice('--root='.length));
    } else if (arg === '--date') {
      const next = argv[i + 1];
      if (!next) throw new Error('Missing value for --date');
      opts.date = next;
      i += 1;
    } else if (arg.startsWith('--date=')) {
      opts.date = arg.slice('--date='.length);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      opts.positionals.push(arg);
    }
  }

  return opts;
}

function readText(root, relPath) {
  return fs.readFileSync(path.join(root, relPath), 'utf8');
}

function writeText(root, relPath, content) {
  fs.writeFileSync(path.join(root, relPath), content, 'utf8');
}

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function formatJsonLike(raw, data) {
  const eol = detectEol(raw);
  const trailingNewline = raw.endsWith('\n') ? eol : '';
  const serialized = JSON.stringify(data, null, 2).replace(/\n/g, eol);
  return serialized + trailingNewline;
}

function checkVersionMetadata(root) {
  const errors = [];

  const pkg = JSON.parse(readText(root, 'package.json'));
  const pkgVersion = pkg.version;
  if (typeof pkgVersion !== 'string' || !SEMVER_RE.test(pkgVersion)) {
    errors.push(`package.json: invalid version "${pkgVersion}" (expected semver)`);
  }

  const lock = JSON.parse(readText(root, 'package-lock.json'));
  if (lock.version !== pkgVersion) {
    errors.push(`package-lock.json: root version "${lock.version}" !== package.json "${pkgVersion}"`);
  }
  const lockRootPkgVersion = lock.packages?.['']?.version;
  if (lockRootPkgVersion !== pkgVersion) {
    errors.push(`package-lock.json: packages[""].version "${lockRootPkgVersion}" !== package.json "${pkgVersion}"`);
  }

  const config = readText(root, 'js/config.js');
  const configMatch = config.match(CONFIG_VERSION_RE);
  if (!configMatch) {
    errors.push('js/config.js: missing SITE_CONFIG.version entry');
  } else if (configMatch[2] !== pkgVersion) {
    errors.push(`js/config.js: SITE_CONFIG.version "${configMatch[2]}" !== package.json "${pkgVersion}"`);
  }

  const versionTxt = readText(root, 'VERSION.txt').trim();
  if (!isValidUtcBuild(versionTxt)) {
    errors.push(`VERSION.txt: invalid build "${versionTxt}" (expected valid 12-digit UTC timestamp YYYYMMDDHHmm)`);
  }

  const sw = readText(root, 'service-worker.js');
  const swMatch = sw.match(SW_VERSION_RE);
  if (!swMatch) {
    errors.push('service-worker.js: missing APP_VERSION constant');
  } else if (swMatch[2] !== versionTxt) {
    errors.push(`service-worker.js: APP_VERSION "${swMatch[2]}" !== VERSION.txt "${versionTxt}"`);
  }

  const changelog = readText(root, 'CHANGELOG.md');
  const headingMatch = changelog.match(CHANGELOG_HEADING_RE);
  if (!headingMatch) {
    errors.push('CHANGELOG.md: missing "## <version> - YYYY-MM-DD" heading');
  } else {
    const [, clVersion, clDate] = headingMatch;
    if (clVersion !== pkgVersion) {
      errors.push(`CHANGELOG.md: top heading version "${clVersion}" !== package.json "${pkgVersion}"`);
    }
    if (!isValidCalendarDate(clDate)) {
      errors.push(`CHANGELOG.md: top heading date "${clDate}" is not a valid calendar date YYYY-MM-DD`);
    }
  }

  if (errors.length > 0) {
    console.error('Version metadata check FAILED:');
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    return 1;
  }

  console.log(`Version metadata check OK: ${pkgVersion} (build ${versionTxt}, changelog ${headingMatch[2]})`);
  return 0;
}

function scaffoldChangelog(raw, version, date) {
  const eol = detectEol(raw);
  const block = [
    `## ${version} - ${date}`,
    '',
    '### 修复与优化',
    '',
    '- 待补充本次变更说明。',
    '',
    '',
  ].join(eol);

  const match = raw.match(/^##\s+/m);
  if (match && typeof match.index === 'number') {
    return raw.slice(0, match.index) + block + raw.slice(match.index);
  }
  const trimmed = raw.endsWith('\n') ? raw : `${raw}${eol}`;
  return `${trimmed}${eol}${block}`;
}

function bumpVersion(opts) {
  const [targetVersion, rawBuild] = opts.positionals;
  if (!targetVersion) {
    throw new Error('Missing <semver> argument. Use --help for usage.');
  }
  if (opts.positionals.length > 2) {
    throw new Error(`Unexpected extra argument: ${opts.positionals[2]}`);
  }
  if (!SEMVER_RE.test(targetVersion)) {
    throw new Error(`Invalid semver "${targetVersion}"`);
  }

  const targetBuild = rawBuild ?? formatUtcBuild();
  if (!isValidUtcBuild(targetBuild)) {
    throw new Error(`Invalid build timestamp "${targetBuild}" (expected valid 12-digit UTC timestamp YYYYMMDDHHmm)`);
  }

  const targetDate = opts.date ?? formatUtcDate();
  if (!isValidCalendarDate(targetDate)) {
    throw new Error(`Invalid --date "${targetDate}" (expected valid calendar date YYYY-MM-DD)`);
  }

  const root = opts.root;
  const changes = [];

  // 1. package.json
  const pkgRaw = readText(root, 'package.json');
  const pkg = JSON.parse(pkgRaw);
  const prevPkgVersion = pkg.version;
  pkg.version = targetVersion;
  changes.push({
    file: 'package.json',
    summary: `version: ${prevPkgVersion} -> ${targetVersion}`,
    content: formatJsonLike(pkgRaw, pkg),
  });

  // 2. package-lock.json
  const lockRaw = readText(root, 'package-lock.json');
  const lock = JSON.parse(lockRaw);
  const prevLockVersion = lock.version;
  const prevLockRootVersion = lock.packages?.['']?.version;
  lock.version = targetVersion;
  if (lock.packages && lock.packages['']) {
    lock.packages[''].version = targetVersion;
  } else {
    throw new Error('package-lock.json is missing packages[""] entry');
  }
  changes.push({
    file: 'package-lock.json',
    summary: `version: ${prevLockVersion} -> ${targetVersion}, packages[""].version: ${prevLockRootVersion} -> ${targetVersion}`,
    content: formatJsonLike(lockRaw, lock),
  });

  // 3. js/config.js
  const configRaw = readText(root, 'js/config.js');
  const configMatch = configRaw.match(CONFIG_VERSION_RE);
  if (!configMatch) {
    throw new Error('js/config.js is missing SITE_CONFIG.version entry');
  }
  changes.push({
    file: 'js/config.js',
    summary: `SITE_CONFIG.version: ${configMatch[2]} -> ${targetVersion}`,
    content: configRaw.replace(CONFIG_VERSION_RE, `$1${targetVersion}$3`),
  });

  // 4. VERSION.txt
  const versionTxtRaw = readText(root, 'VERSION.txt');
  const prevBuild = versionTxtRaw.trim();
  const versionTxtEnding = versionTxtRaw.endsWith('\r\n') ? '\r\n' : versionTxtRaw.endsWith('\n') ? '\n' : '';
  changes.push({
    file: 'VERSION.txt',
    summary: `${prevBuild} -> ${targetBuild}`,
    content: `${targetBuild}${versionTxtEnding}`,
  });

  // 5. service-worker.js
  const swRaw = readText(root, 'service-worker.js');
  const swMatch = swRaw.match(SW_VERSION_RE);
  if (!swMatch) {
    throw new Error('service-worker.js is missing APP_VERSION constant');
  }
  changes.push({
    file: 'service-worker.js',
    summary: `APP_VERSION: ${swMatch[2]} -> ${targetBuild}`,
    content: swRaw.replace(SW_VERSION_RE, `$1${targetBuild}$3`),
  });

  // 6. CHANGELOG.md
  const changelogRaw = readText(root, 'CHANGELOG.md');
  const targetHeadingRe = new RegExp(`^##\\s+${escapeRegExp(targetVersion)}\\s+-\\s+\\d{4}-\\d{2}-\\d{2}\\s*$`, 'm');
  const hasChangelogSection = targetHeadingRe.test(changelogRaw);
  let changelogWarning = null;

  if (!hasChangelogSection) {
    if (opts.scaffoldChangelog) {
      changes.push({
        file: 'CHANGELOG.md',
        summary: `insert section "## ${targetVersion} - ${targetDate}"`,
        content: scaffoldChangelog(changelogRaw, targetVersion, targetDate),
      });
    } else {
      changelogWarning = `CHANGELOG.md has no "## ${targetVersion} - YYYY-MM-DD" section yet (pass --scaffold-changelog to insert a template).`;
    }
  }

  const modeLabel = opts.dryRun ? '[dry-run] Planned updates' : 'Updated version metadata';
  console.log(`${modeLabel} -> ${targetVersion} (build ${targetBuild}):`);
  for (const item of changes) {
    console.log(`  - ${item.file}: ${item.summary}`);
    if (!opts.dryRun) {
      writeText(root, item.file, item.content);
    }
  }

  if (changelogWarning) {
    console.warn(`WARN: ${changelogWarning}`);
  } else if (hasChangelogSection) {
    console.log(`  - CHANGELOG.md: already contains section for ${targetVersion}`);
  }

  return 0;
}

function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printUsage(process.stdout);
      process.exit(0);
    }
    if (opts.check) {
      if (opts.positionals.length > 0) {
        throw new Error('--check does not accept positional arguments');
      }
      process.exit(checkVersionMetadata(opts.root));
    }
    process.exit(bumpVersion(opts));
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}

main();
