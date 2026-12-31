import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, '..');
const BUMP_SCRIPT = path.join(ROOT, 'scripts', 'bump-version.mjs');
const DEPLOY_VPS_SCRIPT = path.join(ROOT, 'scripts', 'deploy-vps.sh');

function createFixtureRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'libretv-bump-test-'));
  fs.mkdirSync(path.join(dir, 'js'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'libretv', version: '1.9.8', scripts: {} }, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'package-lock.json'),
    JSON.stringify(
      {
        name: 'libretv',
        version: '1.9.8',
        lockfileVersion: 3,
        packages: { '': { name: 'libretv', version: '1.9.8' } },
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'js', 'config.js'),
    "const SITE_CONFIG = {\n    name: 'LibreTV',\n    version: '1.9.8'\n};\n",
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'VERSION.txt'), '202612311725\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'service-worker.js'),
    "const APP_VERSION = '202612311725';\nconst CACHE = `libretv-${APP_VERSION}`;\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'CHANGELOG.md'),
    '# Changelog\n\nAll notable changes.\n\n## 1.9.8 - 2026-12-31\n\n### 修复与优化\n\n- previous release\n',
    'utf8'
  );

  return dir;
}

function runBump(args) {
  return spawnSync(process.execPath, [BUMP_SCRIPT, ...args], {
    encoding: 'utf8',
    cwd: ROOT,
  });
}

test('V41: deploy-vps.sh syntax, root:root env perms, and REPO_URL/BRANCH overrides', () => {
  const syntax = spawnSync('bash', ['-n', DEPLOY_VPS_SCRIPT], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);

  const script = fs.readFileSync(DEPLOY_VPS_SCRIPT, 'utf8');
  assert.match(script, /chown root:root "\$tmp_env"/);
  assert.match(script, /chmod 0600 "\$tmp_env"/);
  assert.doesNotMatch(script, /chown root:"\$APP_GROUP"/);
  assert.match(script, /0600 root:root;/);

  assert.match(script, /repo_url="\$\{REPO_URL:-https:\/\/github\.com\/wxst\/LibreTV\.git\}"/);
  assert.match(script, /branch="\$\{BRANCH:-main\}"/);
  assert.match(script, /\[\[ "\$repo_url" == -\* \]\]/);
  assert.match(script, /remote set-url origin -- "\$REPO_URL"/);
  assert.match(script, /fetch --quiet origin "\+refs\/heads\/\$BRANCH:refs\/remotes\/origin\/\$BRANCH"/);
  assert.match(script, /git clone --branch "\$BRANCH" --single-branch -- "\$REPO_URL" "\$APP_DIR"/);

  const badPort = spawnSync('bash', [DEPLOY_VPS_SCRIPT, 'user@example.invalid', '99999'], {
    encoding: 'utf8',
  });
  assert.notEqual(badPort.status, 0);
  assert.match(badPort.stderr, /out of range/);

  const badRepo = spawnSync('bash', [DEPLOY_VPS_SCRIPT, 'user@example.invalid', '8080'], {
    encoding: 'utf8',
    env: { ...process.env, REPO_URL: '--upload-pack=/tmp/evil' },
  });
  assert.notEqual(badRepo.status, 0);
  assert.match(badRepo.stderr, /invalid REPO_URL/);

  const badBranch = spawnSync('bash', [DEPLOY_VPS_SCRIPT, 'user@example.invalid', '8080'], {
    encoding: 'utf8',
    env: { ...process.env, BRANCH: '-evil' },
  });
  assert.notEqual(badBranch.status, 0);
  assert.match(badBranch.stderr, /invalid BRANCH/);

  // Verify the exact remote git sync block handles single-branch clones switching to a new branch & REPO_URL
  const syncStart = script.indexOf('if [ -d "$APP_DIR/.git" ]; then');
  const syncEnd = script.indexOf('\nfi\n', syncStart);
  assert.ok(syncStart >= 0 && syncEnd > syncStart, 'git sync block not found');
  const syncSnippet = script.slice(syncStart, syncEnd + 4);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libretv-deploy-git-'));
  try {
    const bare1 = path.join(tmpDir, 'origin1.git');
    const bare2 = path.join(tmpDir, 'origin2.git');
    const work = path.join(tmpDir, 'work');
    const appDir = path.join(tmpDir, 'app');

    execFileSync('git', ['init', '--bare', '-b', 'main', bare1]);
    execFileSync('git', ['init', '-b', 'main', work]);
    execFileSync('git', ['-C', work, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', work, 'config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(work, 'README.md'), 'main-v1\n', 'utf8');
    execFileSync('git', ['-C', work, 'add', '.']);
    execFileSync('git', ['-C', work, 'commit', '-m', 'main v1']);
    execFileSync('git', ['-C', work, 'remote', 'add', 'origin', bare1]);
    execFileSync('git', ['-C', work, 'push', 'origin', 'main']);

    // Clone origin1 single-branch main
    const cloneEnv = { ...process.env, APP_DIR: appDir, REPO_URL: bare1, BRANCH: 'main' };
    assert.equal(spawnSync('bash', ['-euo', 'pipefail', '-c', syncSnippet], { env: cloneEnv, encoding: 'utf8' }).status, 0);

    // Create a second bare repo with a non-main branch "release/test"
    execFileSync('git', ['init', '--bare', '-b', 'main', bare2]);
    execFileSync('git', ['-C', work, 'push', bare2, 'main']);
    execFileSync('git', ['-C', work, 'checkout', '-b', 'release/test']);
    fs.writeFileSync(path.join(work, 'README.md'), 'release-v2\n', 'utf8');
    execFileSync('git', ['-C', work, 'commit', '-am', 'release v2']);
    execFileSync('git', ['-C', work, 'push', bare2, 'release/test']);

    // Upgrade existing single-branch clone to new REPO_URL & new BRANCH
    const switchEnv = { ...process.env, APP_DIR: appDir, REPO_URL: bare2, BRANCH: 'release/test' };
    const switchRes = spawnSync('bash', ['-euo', 'pipefail', '-c', syncSnippet], { env: switchEnv, encoding: 'utf8' });
    assert.equal(switchRes.status, 0, switchRes.stderr);
    assert.equal(execFileSync('git', ['-C', appDir, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim(), bare2);
    assert.equal(execFileSync('git', ['-C', appDir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim(), 'release/test');
    assert.equal(fs.readFileSync(path.join(appDir, 'README.md'), 'utf8'), 'release-v2\n');

    // Fast-forward update on the same non-main branch
    fs.writeFileSync(path.join(work, 'README.md'), 'release-v3\n', 'utf8');
    execFileSync('git', ['-C', work, 'commit', '-am', 'release v3']);
    execFileSync('git', ['-C', work, 'push', bare2, 'release/test']);
    const ffRes = spawnSync('bash', ['-euo', 'pipefail', '-c', syncSnippet], { env: switchEnv, encoding: 'utf8' });
    assert.equal(ffRes.status, 0, ffRes.stderr);
    assert.equal(fs.readFileSync(path.join(appDir, 'README.md'), 'utf8'), 'release-v3\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V42: bump-version.mjs --check passes on current repository', () => {
  const res = runBump(['--check']);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /Version metadata check OK:/);
});

test('V42: bump-version.mjs supports --dry-run, explicit bump, --scaffold-changelog, and drift detection', () => {
  const dir = createFixtureRoot();
  try {
    // 1. --dry-run does not mutate files
    const dryRun = runBump(['1.9.9', '202701010930', '--dry-run', '--scaffold-changelog', '--date', '2027-01-01', '--root', dir]);
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.match(dryRun.stdout, /\[dry-run\]/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '1.9.8');
    assert.equal(fs.readFileSync(path.join(dir, 'VERSION.txt'), 'utf8').trim(), '202612311725');

    // 2. bump without --scaffold-changelog warns and leaves CHANGELOG untouched
    const bumpNoScaffold = runBump(['1.9.9', '202701010930', '--root', dir]);
    assert.equal(bumpNoScaffold.status, 0, bumpNoScaffold.stderr);
    assert.match(bumpNoScaffold.stderr, /CHANGELOG\.md has no "## 1\.9\.9 - YYYY-MM-DD"/);

    // 3. --check catches CHANGELOG mismatch precisely
    const checkMismatch = runBump(['--check', '--root', dir]);
    assert.notEqual(checkMismatch.status, 0);
    assert.match(checkMismatch.stderr, /CHANGELOG\.md: top heading version "1\.9\.8" !== package\.json "1\.9\.9"/);

    // 4. bump with --scaffold-changelog inserts heading and auto-generates UTC build when omitted
    const bumpAuto = runBump(['1.9.10', '--scaffold-changelog', '--date', '2027-01-02', '--root', dir]);
    assert.equal(bumpAuto.status, 0, bumpAuto.stderr);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
    const config = fs.readFileSync(path.join(dir, 'js', 'config.js'), 'utf8');
    const build = fs.readFileSync(path.join(dir, 'VERSION.txt'), 'utf8').trim();
    const sw = fs.readFileSync(path.join(dir, 'service-worker.js'), 'utf8');
    const cl = fs.readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8');

    assert.equal(pkg.version, '1.9.10');
    assert.equal(lock.version, '1.9.10');
    assert.equal(lock.packages[''].version, '1.9.10');
    assert.match(config, /version:\s*'1\.9\.10'/);
    assert.match(build, /^\d{12}$/);
    assert.match(sw, new RegExp(`const APP_VERSION = '${build}';`));
    assert.match(cl, /^# Changelog[\s\S]*?## 1\.9\.10 - 2027-01-02[\s\S]*?## 1\.9\.8 - 2026-12-31/);

    const checkOk = runBump(['--check', '--root', dir]);
    assert.equal(checkOk.status, 0, checkOk.stderr || checkOk.stdout);

    // 5. --check detects drift in service-worker.js, js/config.js, and package-lock.json
    fs.writeFileSync(path.join(dir, 'service-worker.js'), "const APP_VERSION = '202001010000';\n", 'utf8');
    fs.writeFileSync(path.join(dir, 'js', 'config.js'), "const SITE_CONFIG = { version: '1.0.0' };\n", 'utf8');
    lock.packages[''].version = '1.0.0';
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n', 'utf8');

    const checkMultiFail = runBump(['--check', '--root', dir]);
    assert.notEqual(checkMultiFail.status, 0);
    assert.match(checkMultiFail.stderr, /service-worker\.js: APP_VERSION/);
    assert.match(checkMultiFail.stderr, /js\/config\.js: SITE_CONFIG\.version/);
    assert.match(checkMultiFail.stderr, /package-lock\.json: packages\[""\]\.version/);

    // 6. invalid arguments fail fast (including invalid calendar dates/timestamps)
    assert.notEqual(runBump(['not-a-semver', '--root', dir]).status, 0);
    assert.notEqual(runBump(['1.9.11', '202701', '--root', dir]).status, 0);
    assert.notEqual(runBump(['1.9.11', '202699999999', '--root', dir]).status, 0);
    assert.notEqual(runBump(['1.9.11', '202602301200', '--root', dir]).status, 0);
    assert.notEqual(runBump(['1.9.11', '202612312400', '--root', dir]).status, 0);
    assert.notEqual(runBump(['1.9.11', '202612311200', '--date', '2026-13-45', '--root', dir]).status, 0);
    assert.notEqual(runBump(['1.9.11', '202612311200', '--date', '2026-02-30', '--root', dir]).status, 0);

    // 7. --check rejects invalid calendar build and changelog date
    fs.writeFileSync(path.join(dir, 'VERSION.txt'), '202699999999\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'service-worker.js'), "const APP_VERSION = '202699999999';\n", 'utf8');
    fs.writeFileSync(path.join(dir, 'js', 'config.js'), "const SITE_CONFIG = { version: '1.9.10' };\n", 'utf8');
    lock.packages[''].version = '1.9.10';
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n\n## 1.9.10 - 2026-13-45\n\n- bad date\n', 'utf8');

    const checkInvalidCalendar = runBump(['--check', '--root', dir]);
    assert.notEqual(checkInvalidCalendar.status, 0);
    assert.match(checkInvalidCalendar.stderr, /VERSION\.txt: invalid build "202699999999"/);
    assert.match(checkInvalidCalendar.stderr, /CHANGELOG\.md: top heading date "2026-13-45"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('V42: package.json exposes release and smoke scripts, and docs stay aligned', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['version:bump'], 'node scripts/bump-version.mjs');
  assert.equal(pkg.scripts['version:check'], 'node scripts/bump-version.mjs --check');
  assert.equal(pkg.scripts['smoke:experience'], 'node scripts/smoke-experience.mjs');
  assert.equal(pkg.scripts['smoke:quick-play'], 'node scripts/smoke-quick-play.mjs');

  for (const rel of ['scripts/bump-version.mjs', 'scripts/smoke-experience.mjs', 'scripts/smoke-quick-play.mjs']) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), true, `missing ${rel}`);
  }

  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /npm run version:check/);
  assert.match(readme, /npm run version:bump/);
  assert.match(readme, /service-worker\.js/);
  assert.match(readme, /npm run smoke:experience/);
  assert.match(readme, /npm run smoke:quick-play/);

  const androidReadme = fs.readFileSync(path.join(ROOT, 'android', 'README.md'), 'utf8');
  assert.match(androidReadme, /testPhoneDebugUnitTest testTvDebugUnitTest lintPhoneDebug lintTvDebug/);

  // Ensure scripts/bump-version.mjs is valid ES module syntax
  execFileSync(process.execPath, ['--check', BUMP_SCRIPT]);
});
