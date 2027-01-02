import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readRepo = rel => readFile(path.join(ROOT, rel), 'utf8');

test('v1.10.13 smoke-browser checks manifest and service-worker after login via context.request', async () => {
  const src = await readRepo('scripts/smoke-browser.mjs');
  const loginIdx = src.indexOf('loginSmokeContext(context, baseUrl, password)');
  const manifestIdx = src.indexOf("assertHttpOk(context.request, '/manifest.json')");
  const swIdx = src.indexOf("assertHttpOk(context.request, '/service-worker.js')");

  assert.ok(loginIdx >= 0, 'expected loginSmokeContext call');
  assert.ok(manifestIdx > loginIdx, '/manifest.json check must run after loginSmokeContext');
  assert.ok(swIdx > loginIdx, '/service-worker.js check must run after loginSmokeContext');
  assert.match(src, /await\s+request\.get\(url\)/);
  assert.doesNotMatch(src, /await\s+fetch\(url\)/);
});

test('v1.10.13 install-api.sh switches $APP/app only after config/unit writes and daemon-reload/enable', async () => {
  execFileSync('bash', ['-n', path.join(ROOT, 'scripts/install-api.sh')]);
  const script = await readRepo('scripts/install-api.sh');

  const mergeIdx = script.indexOf('merge_env_file "$CONF" "$CONF.new"');
  const enableIdx = script.indexOf('systemctl enable -q libretv-api');
  const switchIdx = script.indexOf('\nswitch_app_link "$release_dir"');
  const restartIdx = script.indexOf('if ! systemctl restart libretv-api; then');

  assert.ok(mergeIdx >= 0 && enableIdx > mergeIdx, 'expected env merge before systemctl enable');
  assert.ok(switchIdx > enableIdx, 'switch_app_link must run after systemctl enable');
  assert.ok(restartIdx > switchIdx, 'switch_app_link must run before systemctl restart');
  assert.ok(script.includes('rollback_release || true'), 'rollback handler must remain intact');

  const occurrences = script.match(/^\s*switch_app_link "\$release_dir"/gm) || [];
  assert.equal(occurrences.length, 1, 'switch_app_link "$release_dir" should appear exactly once');
});

test('v1.10.13 evaluate-sources.mjs avoids Node 20.11+ import.meta.dirname/filename', async () => {
  const src = await readRepo('scripts/evaluate-sources.mjs');
  assert.doesNotMatch(src, /import\.meta\.dirname/);
  assert.doesNotMatch(src, /import\.meta\.filename/);
  assert.match(src, /import\s*\{\s*fileURLToPath\s*\}\s*from\s*'node:url'/);
  assert.match(src, /fileURLToPath\(import\.meta\.url\)/);
});

test('v1.10.13 deploy-vps.sh traps root_headers/root_body cleanup and warns on custom HOST override', async t => {
  execFileSync('bash', ['-n', path.join(ROOT, 'scripts/deploy-vps.sh')]);
  const script = await readRepo('scripts/deploy-vps.sh');

  const trapIdx = script.indexOf(`trap 'rm -f "$root_headers" "$root_body"' EXIT`);
  const mktempHeadersIdx = script.indexOf('root_headers="$(mktemp)"');
  const mktempBodyIdx = script.indexOf('root_body="$(mktemp)"');
  assert.ok(trapIdx >= 0, 'EXIT trap must clean up root_headers and root_body');
  assert.ok(mktempHeadersIdx > trapIdx && mktempBodyIdx > trapIdx, 'trap must be registered before mktemp calls');

  const warnStart = script.indexOf('if [ -f "$ENV_FILE" ]; then\n  prev_host=');
  const warnEnd = script.indexOf('\nchown root:root "$tmp_env"', warnStart);
  assert.ok(warnStart >= 0 && warnEnd > warnStart, 'expected HOST override warning block before writing ENV_FILE');
  const warnBlock = script.slice(warnStart, warnEnd);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'libretv-deploy-host-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const envFile = path.join(dir, 'libretv.env');
  const runWarn = () => spawnSync('bash', ['-euo', 'pipefail', '-c', warnBlock], {
    env: { ...process.env, ENV_FILE: envFile },
    encoding: 'utf8'
  });

  await writeFile(envFile, 'HOST=0.0.0.0\nPORT=8080\n');
  let res = runWarn();
  assert.equal(res.status, 0);
  assert.match(res.stderr, /WARN: overriding previous HOST=0\.0\.0\.0 .* with 127\.0\.0\.1/);

  await writeFile(envFile, 'HOST="10.0.0.5"\r\n');
  res = runWarn();
  assert.equal(res.status, 0);
  assert.match(res.stderr, /WARN: overriding previous HOST=10\.0\.0\.5 .* with 127\.0\.0\.1/);

  await writeFile(envFile, 'HOST=127.0.0.1\n');
  res = runWarn();
  assert.equal(res.status, 0);
  assert.equal(res.stderr, '');
});

test('v1.10.13 issue templates and CONTRIBUTING.md list supported deployment platforms only', async () => {
  for (const file of [
    '.github/ISSUE_TEMPLATE/bug_report.yml',
    '.github/ISSUE_TEMPLATE/migration_support.yml',
    'CONTRIBUTING.md'
  ]) {
    const text = await readRepo(file);
    assert.doesNotMatch(text, /\bVercel\b/i, `${file} must not list Vercel`);
    assert.doesNotMatch(text, /\bNetlify\b/i, `${file} must not list Netlify`);
    for (const platform of ['Cloudflare Pages', 'Docker', 'VPS (systemd)', 'Standalone API']) {
      assert.ok(text.includes(platform), `${file} must list ${platform}`);
    }
    assert.match(text, /Local Node\.js/i, `${file} must list Local Node.js`);
  }
});

test('v1.10.13 deploy-vps.sh ALLOWED_KEYS covers every process.env key read by server.mjs and standalone.mjs', async () => {
  const deployScript = await readRepo('scripts/deploy-vps.sh');
  const match = deployScript.match(/const ALLOWED_KEYS = \[([\s\S]*?)\];/);
  assert.ok(match, 'expected ALLOWED_KEYS array in scripts/deploy-vps.sh');
  const allowedKeys = new Set(
    [...match[1].matchAll(/'([A-Z0-9_]+)'/g)].map(m => m[1])
  );
  const managedKeys = new Set(['HOST', 'PORT']);

  const envKeys = new Set();
  for (const rel of ['server.mjs', 'server-api/standalone.mjs']) {
    const src = await readRepo(rel);
    for (const m of src.matchAll(/process\.env\.([A-Z0-9_]+)/g)) {
      envKeys.add(m[1]);
    }
  }

  assert.ok(envKeys.size > 0, 'expected to discover process.env keys');
  const missing = [...envKeys].filter(key => !managedKeys.has(key) && !allowedKeys.has(key)).sort();
  assert.deepEqual(missing, [], `missing keys in scripts/deploy-vps.sh ALLOWED_KEYS: ${missing.join(', ')}`);
});
