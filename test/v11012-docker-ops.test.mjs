import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_API_MIGRATION_VERSION_RE,
  buildChromiumLaunchOptions,
  readDefaultApiMigrationVersion
} from '../scripts/smoke-helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRYPOINT = path.join(ROOT, 'docker-entrypoint.sh');

async function makeEntrypointHarness(t) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'libretv-v11012-ep-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const binDir = path.join(tmpDir, 'bin');
  const confPath = path.join(tmpDir, 'proxychains.conf');
  const scriptPath = path.join(tmpDir, 'entrypoint.sh');
  const src = await readFile(ENTRYPOINT, 'utf8');
  await writeFile(scriptPath, src.replace('conf="/tmp/proxychains.conf"', `conf="${confPath}"`));
  execFileSync('mkdir', ['-p', binDir]);
  await writeFile(path.join(binDir, 'proxychains4'), '#!/bin/sh\ncat "$3"\n', { mode: 0o755 });
  await writeFile(path.join(binDir, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  const run = proxyUrl => spawnSync('sh', [scriptPath], {
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, PROXY_URL: proxyUrl },
    encoding: 'utf8'
  });
  return { confPath, run };
}

test('v1.10.12 docker-entrypoint.sh parses normal, credentialed, IPv6, and boundary-port PROXY_URL values', async t => {
  const { confPath, run } = await makeEntrypointHarness(t);

  const cases = [
    ['http://10.0.0.2:8080', 'http 10.0.0.2 8080'],
    ['HTTP://proxy.example:80/path?q=1#frag', 'http proxy.example 80'],
    ['socks4://10.0.0.3:1', 'socks4 10.0.0.3 1'],
    ['socks5://10.0.0.4:65535', 'socks5 10.0.0.4 65535'],
    ['socks5://alice@10.0.0.5:1080', 'socks5 10.0.0.5 1080 alice'],
    ['socks5://u%2B1:p/a?s#w%3Dd@10.0.0.6:1080', 'socks5 10.0.0.6 1080 u+1 p/a?s#w=d'],
    ['socks5://u1:p@ss:word@[2001:db8::1]:1080', 'socks5 2001:db8::1 1080 u1 p@ss:word'],
    ['http://[::1]:7890', 'http ::1 7890']
  ];

  for (const [proxyUrl, expectedLine] of cases) {
    const res = run(proxyUrl);
    assert.equal(res.status, 0, `${proxyUrl} should succeed: ${res.stderr}`);
    assert.ok(res.stdout.includes(`[ProxyList]\n${expectedLine}\n`), `expected "${expectedLine}" for ${proxyUrl}`);
    const mode = (await stat(confPath)).mode & 0o777;
    assert.equal(mode, 0o600, `proxychains.conf must be 0600 for ${proxyUrl}`);
  }
});

test('v1.10.12 docker-entrypoint.sh rejects invalid protocols, ports, and injection payloads without leaking secrets', async t => {
  const { run } = await makeEntrypointHarness(t);

  const badCases = [
    'https://SECRETVAL@10.0.0.2:8443',
    'ftp://SECRETVAL@10.0.0.2:21',
    '10.0.0.2:8080',
    'socks5://10.0.0.2',
    'socks5://[::1]',
    'socks5://10.0.0.2:0',
    'socks5://10.0.0.2:65536',
    'socks5://10.0.0.2:abc',
    'socks5://u:SECRETVAL%0ainject@10.0.0.2:1080',
    'socks5://u:SECRETVAL%0dinject@10.0.0.2:1080',
    'socks5://u:SECRETVAL%20space@10.0.0.2:1080',
    'socks5://u:SECRETVAL%00nul@10.0.0.2:1080',
    'socks5://u:SECRETVAL%7fdel@10.0.0.2:1080',
    'socks5://u:SECRETVAL@10.0.0.2:1080\nsocks5 1.2.3.4 9999',
    'socks5://u:SECRETVAL@bad host:1080',
    'socks5://u:SECRETVAL@[2001:db8::1]extra:1080'
  ];

  for (const bad of badCases) {
    const res = run(bad);
    assert.notEqual(res.status, 0, `must reject ${bad}`);
    assert.doesNotMatch(`${res.stdout}\n${res.stderr}`, /SECRETVAL|inject|space|nul|del/, `must not leak secret for ${bad}`);
  }
});

test('v1.10.12 smoke-helpers, bump-version help, and evaluate-sources option validation', async () => {
  const version = await readDefaultApiMigrationVersion();
  const configSrc = await readFile(path.join(ROOT, 'js/config.js'), 'utf8');
  assert.equal(version, configSrc.match(DEFAULT_API_MIGRATION_VERSION_RE)?.[1]);

  const prevPath = process.env.CHROMIUM_PATH;
  try {
    delete process.env.CHROMIUM_PATH;
    assert.equal(Object.hasOwn(buildChromiumLaunchOptions(), 'executablePath'), false);
    process.env.CHROMIUM_PATH = '/custom/chromium';
    assert.equal(buildChromiumLaunchOptions().executablePath, '/custom/chromium');
  } finally {
    if (prevPath === undefined) delete process.env.CHROMIUM_PATH;
    else process.env.CHROMIUM_PATH = prevPath;
  }

  const bumpHelp = spawnSync(process.execPath, [path.join(ROOT, 'scripts/bump-version.mjs'), '--help'], {
    encoding: 'utf8'
  });
  assert.equal(bumpHelp.status, 0);
  assert.match(bumpHelp.stdout, /npm run android-update:check/);

  for (const flag of ['--candidates', '--json']) {
    const missing = spawnSync(process.execPath, [path.join(ROOT, 'scripts/evaluate-sources.mjs'), flag], {
      encoding: 'utf8'
    });
    assert.notEqual(missing.status, 0, `${flag} without value must fail`);
    assert.match(missing.stderr, new RegExp(`Missing value for ${flag}`));
  }
});
