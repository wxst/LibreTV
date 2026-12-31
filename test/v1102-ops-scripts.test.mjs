import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, chmod, stat, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const ROOT = new URL('..', import.meta.url);
const readRepoFile = (rel) => readFile(new URL(rel, ROOT), 'utf8');

function extractBashFunction(script, name) {
  const re = new RegExp(`^${name}\\(\\)\\s*\\{[\\s\\S]*?^\\}`, 'm');
  const match = script.match(re);
  assert.ok(match, `expected function ${name}() in script`);
  return match[0];
}

test('install-api.sh preserves custom env vars, quotes, comments, blank lines and enforces 0600', async () => {
  const script = await readRepoFile('scripts/install-api.sh');
  const oldFn = extractBashFunction(script, 'old');
  const mergeFn = extractBashFunction(script, 'merge_env_file');

  const dir = await mkdtemp(join(tmpdir(), 'libretv-install-api-test-'));
  try {
    const confPath = join(dir, 'libretv-api.env');
    const outPath = join(dir, 'libretv-api.env.new');
    const initial = [
      '# LibreTV standalone API config',
      '',
      'API_KEY="legacy-key-123"',
      'HOST=0.0.0.0',
      'PORT=8787',
      'CORS_ORIGIN="https://a.example,https://b.example"',
      'TRUST_PROXY=1',
      "BLOCKED_HOSTS='internal.local,metadata.google.internal'",
      'BLOCKED_IP_PREFIXES=10.0.0.0/8,172.16.0.0/12',
      'HTTP_PROXY=http://127.0.0.1:7890',
      'HTTPS_PROXY=http://127.0.0.1:7890',
      'NO_PROXY=localhost,127.0.0.1',
      'PROXY_URL=https://proxy.example/fetch?mode=raw',
      '',
      '# duplicate keys should be collapsed',
      'PORT=9999',
      'API_KEY=dup-key',
    ].join('\n');
    await writeFile(confPath, initial, 'utf8');

    const harness = `
set -euo pipefail
CONF=${JSON.stringify(confPath)}
${oldFn}
${mergeFn}
api_key="$(old API_KEY)"
host="$(old HOST)"
port="9090"
umask 077
merge_env_file "$CONF" ${JSON.stringify(outPath)} "$api_key" "$host" "$port"
chmod 600 ${JSON.stringify(outPath)}
mv ${JSON.stringify(outPath)} "$CONF"
`;
    const res = spawnSync('bash', ['-c', harness], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.includes('legacy-key-123'), false, 'must not echo API_KEY to stdout');
    assert.equal(res.stderr.includes('legacy-key-123'), false, 'must not echo API_KEY to stderr');

    const mode = (await stat(confPath)).mode & 0o777;
    assert.equal(mode, 0o600);

    const updated = await readFile(confPath, 'utf8');
    const expected = [
      '# LibreTV standalone API config',
      '',
      'API_KEY=legacy-key-123',
      'HOST=0.0.0.0',
      'PORT=9090',
      'CORS_ORIGIN="https://a.example,https://b.example"',
      'TRUST_PROXY=1',
      "BLOCKED_HOSTS='internal.local,metadata.google.internal'",
      'BLOCKED_IP_PREFIXES=10.0.0.0/8,172.16.0.0/12',
      'HTTP_PROXY=http://127.0.0.1:7890',
      'HTTPS_PROXY=http://127.0.0.1:7890',
      'NO_PROXY=localhost,127.0.0.1',
      'PROXY_URL=https://proxy.example/fetch?mode=raw',
      '',
      '# duplicate keys should be collapsed',
    ].join('\n') + '\n';
    assert.equal(updated, expected);

    // Fresh install (no existing file) creates API_KEY, HOST, PORT cleanly.
    const freshPath = join(dir, 'fresh.env');
    const freshHarness = `
set -euo pipefail
CONF=${JSON.stringify(freshPath)}
${oldFn}
${mergeFn}
umask 077
merge_env_file "$CONF" ${JSON.stringify(outPath)} "new-key-456" "127.0.0.1" "8787"
chmod 600 ${JSON.stringify(outPath)}
mv ${JSON.stringify(outPath)} "$CONF"
`;
    const freshRes = spawnSync('bash', ['-c', freshHarness], { encoding: 'utf8' });
    assert.equal(freshRes.status, 0, freshRes.stderr);
    assert.equal(await readFile(freshPath, 'utf8'), 'API_KEY=new-key-456\nHOST=127.0.0.1\nPORT=8787\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('install-api.sh checks GET /api/v1/filters for HTTP 200 with X-API-Key via curl -K -', async () => {
  const script = await readRepoFile('scripts/install-api.sh');
  assert.match(script, /header = "X-API-Key: %s"/);
  assert.match(script, /curl -s -K -.*\/api\/v1\/filters/);
  assert.match(script, /if \[ "\$filters_code" = "200" \]/);
  assert.equal(/echo[^\n]*\$api_key/.test(script), false, 'must not echo API_KEY');
});

test('libretv-update.sh dynamically detects non-main branch, supports UPDATE_BRANCH, and handles detached HEAD', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'libretv-update-test-'));
  try {
    const bareDir = join(dir, 'origin.git');
    const workDir = join(dir, 'work');
    const appDir = join(dir, 'app');
    const binDir = join(dir, 'bin');
    const lockDir = join(dir, 'lock');
    await mkdir(binDir, { recursive: true });
    await mkdir(lockDir, { recursive: true });

    // Minimal shims so the updater can run on macOS/Linux without systemd or network.
    const writeShim = async (name, body) => {
      const p = join(binDir, name);
      await writeFile(p, `#!/usr/bin/env bash\n${body}\n`, 'utf8');
      await chmod(p, 0o755);
    };
    await writeShim('flock', 'exit 0');
    await writeShim('systemctl', 'exit 0');
    await writeShim('curl', `
url="\${@: -1}"
case "$url" in
  */api/auth/status) printf '200' ;;
  */server.mjs) printf '404' ;;
  */proxy/*) printf '401' ;;
  *) printf '500' ;;
esac
`);

    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    execFileSync('git', ['init', '--bare', bareDir], { encoding: 'utf8' });
    execFileSync('git', ['clone', bareDir, workDir], { encoding: 'utf8' });
    git(workDir, 'config', 'user.email', 'test@example.com');
    git(workDir, 'config', 'user.name', 'Test User');
    git(workDir, 'checkout', '-b', 'release/v1.10.2');
    await writeFile(join(workDir, 'server.mjs'), 'console.log("v1");\n', 'utf8');
    git(workDir, 'add', 'server.mjs');
    git(workDir, 'commit', '-m', 'init v1');
    git(workDir, 'push', '-u', 'origin', 'release/v1.10.2');

    execFileSync('git', ['clone', '--branch', 'release/v1.10.2', '--single-branch', bareDir, appDir], { encoding: 'utf8' });

    // Push a second commit on release/v1.10.2.
    await writeFile(join(workDir, 'server.mjs'), 'console.log("v2");\n', 'utf8');
    git(workDir, 'add', 'server.mjs');
    git(workDir, 'commit', '-m', 'bump v2');
    git(workDir, 'push', 'origin', 'release/v1.10.2');
    const v2Head = git(workDir, 'rev-parse', 'HEAD');

    const updateScript = new URL('scripts/libretv-update.sh', ROOT).pathname;
    const baseEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      APP_DIR: appDir,
      LOCK_FILE: join(lockDir, 'update.lock'),
      ENV_FILE: join(dir, 'missing.env'),
      NODE_BIN: process.execPath,
    };

    // 1. Dynamically detects release/v1.10.2 and fast-forwards.
    const run1 = spawnSync('bash', [updateScript], { env: baseEnv, encoding: 'utf8' });
    assert.equal(run1.status, 0, `${run1.stdout}\n${run1.stderr}`);
    assert.match(run1.stdout, /release\/v1\.10\.2/);
    assert.equal(git(appDir, 'rev-parse', 'HEAD'), v2Head);

    // 2. Detached HEAD without UPDATE_BRANCH skips safely with exit 0.
    git(appDir, 'checkout', '--detach', 'HEAD');
    const run2 = spawnSync('bash', [updateScript], { env: baseEnv, encoding: 'utf8' });
    assert.equal(run2.status, 0, `${run2.stdout}\n${run2.stderr}`);
    assert.match(run2.stdout, /Detached HEAD/i);

    // 3. Invalid UPDATE_BRANCH is rejected.
    const run3 = spawnSync('bash', [updateScript], {
      env: { ...baseEnv, UPDATE_BRANCH: '--bad' },
      encoding: 'utf8',
    });
    assert.notEqual(run3.status, 0);
    assert.match(run3.stderr, /invalid branch name/i);

    // 4. Explicit UPDATE_BRANCH overrides current branch.
    git(appDir, 'checkout', 'release/v1.10.2');
    const run4 = spawnSync('bash', [updateScript], {
      env: { ...baseEnv, UPDATE_BRANCH: 'release/v1.10.2' },
      encoding: 'utf8',
    });
    assert.equal(run4.status, 0, `${run4.stdout}\n${run4.stderr}`);
    assert.match(run4.stdout, /Already up to date on release\/v1\.10\.2/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('smoke scripts dynamically load DEFAULT_API_MIGRATION_VERSION from js/config.js', async () => {
  const configJs = await readRepoFile('js/config.js');
  const configMatch = configJs.match(/const\s+DEFAULT_API_MIGRATION_VERSION\s*=\s*['"]([^'"]+)['"]/);
  assert.ok(configMatch, 'DEFAULT_API_MIGRATION_VERSION must exist in js/config.js');
  const currentVersion = configMatch[1];

  for (const path of ['scripts/smoke-experience.mjs', 'scripts/smoke-quick-play.mjs']) {
    const src = await readRepoFile(path);
    assert.equal(src.includes('20260511-sources-v2'), false, `${path} must not hardcode stale migration version`);
    assert.match(src, /new URL\('\.\.\/js\/config\.js',\s*import\.meta\.url\)/);
    const reMatch = src.match(/configSource\.match\((\/.*\/)\)/);
    assert.ok(reMatch, `${path} must extract DEFAULT_API_MIGRATION_VERSION with regex`);
    const literal = reMatch[1];
    const parsedRe = new RegExp(literal.slice(1, literal.lastIndexOf('/')), literal.slice(literal.lastIndexOf('/') + 1));
    const parsed = configJs.match(parsedRe);
    assert.equal(parsed?.[1], currentVersion, `${path} regex must parse current version from js/config.js`);
    assert.match(src, /localStorage\.setItem\('defaultApiMigrationVersion',migrationVersion\)/);
  }
});

test('CI workflow reuses npm run version:check instead of inline node -e duplicate', async () => {
  const ci = await readRepoFile('.github/workflows/ci.yml');
  assert.match(ci, /name:\s*Check version consistency\s*\n\s*run:\s*npm run version:check/);
  assert.equal(ci.includes('SITE_CONFIG'), false, 'CI should not duplicate inline version check');
});
