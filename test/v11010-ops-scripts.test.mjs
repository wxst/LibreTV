import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm, mkdir, symlink, readlink, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { renderEnvInjection } from '../server-api/auth.mjs';

const execFileAsync = promisify(execFile);
const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

function runNodeStdin(code, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', exitCode => {
      if (exitCode === 0) {
        resolve({ stdout, stderr });
      } else {
        const err = new Error(`node - exited with code ${exitCode}: ${stderr}`);
        err.code = exitCode;
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      }
    });
    child.stdin.end(code);
  });
}

function extractHeredoc(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start >= 0, `missing marker: ${startMarker}`);
  const bodyStart = start + startMarker.length;
  const end = src.indexOf(endMarker, bodyStart);
  assert.ok(end > bodyStart, `missing end marker: ${endMarker}`);
  return src.slice(bodyStart, end);
}

test('v1.10.10 ops scripts pass bash -n syntax validation', async () => {
  for (const rel of [
    'scripts/deploy-vps.sh',
    'scripts/install-api.sh',
    'scripts/libretv-update.sh',
  ]) {
    const abs = new URL(`../${rel}`, import.meta.url).pathname;
    await execFileAsync('bash', ['-n', abs]);
  }
});

test('v1.10.10 P1-15: deploy-vps.sh preserves 6 new env keys and warns unknown key names without leaking values', async () => {
  const script = await read('scripts/deploy-vps.sh');
  const nodeSrc = extractHeredoc(script, `<<'NODE_EOF'\n`, '\nNODE_EOF');

  const dir = await mkdtemp(join(tmpdir(), 'libretv-deploy-env-'));
  try {
    const envFile = join(dir, 'libretv.env');
    const serviceFile = join(dir, 'libretv.service');
    const outFile = join(dir, 'out.env');

    await writeFile(
      serviceFile,
      [
        '[Service]',
        'Environment="HTTP_PROXY=http://old-proxy:3128" "UNKNOWN_SVC_KEY=svc_secret_value_999"',
        'Environment=HOST=0.0.0.0 PORT=9000',
      ].join('\n'),
      'utf8'
    );
    await writeFile(
      envFile,
      [
        'PROXY_IDLE_TIMEOUT=15000',
        'FILTERED_HEADERS=x-secret,set-cookie',
        'API_V1_MAX_CONCURRENT=12',
        'HTTP_PROXY=http://127.0.0.1:7890',
        'HTTPS_PROXY=http://127.0.0.1:7891',
        'NO_PROXY=localhost,127.0.0.1',
        'UNKNOWN_ENV_KEY=super_secret_never_print_12345',
        'HOST=10.0.0.1',
        'PORT=8888',
      ].join('\n') + '\n',
      'utf8'
    );

    const { stdout, stderr } = await runNodeStdin(
      nodeSrc,
      [envFile, serviceFile, '8080', outFile]
    );
    const outText = await readFile(outFile, 'utf8');

    for (const [k, v] of [
      ['PROXY_IDLE_TIMEOUT', '15000'],
      ['FILTERED_HEADERS', 'x-secret,set-cookie'],
      ['API_V1_MAX_CONCURRENT', '12'],
      ['HTTP_PROXY', 'http://127.0.0.1:7890'],
      ['HTTPS_PROXY', 'http://127.0.0.1:7891'],
      ['NO_PROXY', 'localhost,127.0.0.1'],
    ]) {
      assert.ok(stdout.split(',').includes(k), `stdout should list preserved key ${k}`);
      assert.ok(outText.includes(`${k}=${v}\n`), `out.env should contain ${k}=${v}`);
    }

    assert.ok(outText.includes('HOST=127.0.0.1\n'));
    assert.ok(outText.includes('PORT=8080\n'));

    // Unknown keys warned by name only; HOST/PORT not warned; secret values never printed
    assert.match(stderr, /WARN: ignoring unknown env keys: UNKNOWN_ENV_KEY, UNKNOWN_SVC_KEY/);
    assert.doesNotMatch(stderr, /\bHOST\b/);
    assert.doesNotMatch(stderr, /\bPORT\b/);
    assert.doesNotMatch(stdout + stderr, /super_secret_never_print_12345/);
    assert.doesNotMatch(stdout + stderr, /svc_secret_value_999/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v1.10.10 P2-38: deploy-vps.sh homepage self-check allows unrelated 64-hex and catches real leaks silently', async () => {
  const script = await read('scripts/deploy-vps.sh');
  assert.doesNotMatch(script, /grep -qiE '\[0-9a-f\]\{64\}'/);

  const checkSrc = extractHeredoc(script, `<<'CHECK_EOF'\n`, '\nCHECK_EOF');
  const dir = await mkdtemp(join(tmpdir(), 'libretv-root-check-'));
  try {
    const fakeHash = 'deadbeef'.repeat(8);
    const otherHex = '0123456789abcdef'.repeat(4);
    const envFile = join(dir, 'libretv.env');
    await writeFile(envFile, `PASSWORD_HASH="${fakeHash}"\n`, 'utf8');

    const bodyFile = join(dir, 'index.html');

    // 1. Real rendered index.html (with PASSWORD_PROTECTED / AUTH_MODE) should PASS
    const rawIndex = await read('index.html');
    const renderedIndex = renderEnvInjection(rawIndex, { passwordConfigured: true });
    await writeFile(bodyFile, renderedIndex, 'utf8');
    await runNodeStdin(checkSrc, [bodyFile, envFile]);

    // 1b. Unrelated 64-hex string (e.g. build hash / SRI) should PASS
    await writeFile(bodyFile, `<html><meta name="build" content="${otherHex}"></html>`, 'utf8');
    await runNodeStdin(checkSrc, [bodyFile, envFile]);

    // 2. Unreplaced raw index.html ({{PASSWORD}} / window.__ENV__.PASSWORD =) should FAIL
    await writeFile(bodyFile, rawIndex, 'utf8');
    await assert.rejects(
      runNodeStdin(checkSrc, [bodyFile, envFile]),
      err => /unsafe PASSWORD\/PASSWORD_HASH/.test(err.stderr)
    );

    // 2b. Bracket notation window.__ENV__['PASSWORD'] / ['PASSWORD_HASH'] leak should FAIL
    await writeFile(bodyFile, `<html><script>window.__ENV__['PASSWORD_HASH'] = 'x';</script></html>`, 'utf8');
    await assert.rejects(
      runNodeStdin(checkSrc, [bodyFile, envFile]),
      err => /unsafe PASSWORD\/PASSWORD_HASH/.test(err.stderr)
    );

    // 2c. Standalone {{PASSWORD}} template marker should FAIL
    await writeFile(bodyFile, `<html><body>{{PASSWORD}}</body></html>`, 'utf8');
    await assert.rejects(
      runNodeStdin(checkSrc, [bodyFile, envFile]),
      err => /unsafe PASSWORD\/PASSWORD_HASH/.test(err.stderr)
    );

    // 3. PASSWORD_HASH identifier leak should FAIL
    await writeFile(bodyFile, `<html><script>const x = "PASSWORD_HASH";</script></html>`, 'utf8');
    await assert.rejects(
      runNodeStdin(checkSrc, [bodyFile, envFile]),
      err => /unsafe PASSWORD\/PASSWORD_HASH/.test(err.stderr)
    );

    // 4. Actual PASSWORD_HASH value leak (case-insensitive) should FAIL without echoing value
    await writeFile(bodyFile, `<html><body>${fakeHash.toUpperCase()}</body></html>`, 'utf8');
    await assert.rejects(
      runNodeStdin(checkSrc, [bodyFile, envFile]),
      err => {
        assert.match(err.stderr, /leaked configured PASSWORD_HASH value/);
        assert.ok(!err.stderr.toLowerCase().includes(fakeHash), 'must never echo secret hash');
        assert.ok(!err.stdout.toLowerCase().includes(fakeHash), 'must never echo secret hash');
        return true;
      }
    );

    // 5. PASSWORD-only env file: leaked SHA-256 derived hash should FAIL without echoing secret
    const pwOnlyEnv = join(dir, 'pw-only.env');
    const secretPw = 'TestOnlyPass!9876';
    const derivedHash = createHash('sha256').update(secretPw).digest('hex');
    await writeFile(pwOnlyEnv, `PASSWORD="${secretPw}"\n`, 'utf8');
    await writeFile(bodyFile, `<html><body>${derivedHash}</body></html>`, 'utf8');
    await assert.rejects(
      runNodeStdin(checkSrc, [bodyFile, pwOnlyEnv]),
      err => {
        assert.match(err.stderr, /leaked derived PASSWORD_HASH value/);
        assert.ok(!err.stderr.includes(secretPw), 'must never echo password');
        assert.ok(!err.stderr.includes(derivedHash), 'must never echo derived hash');
        return true;
      }
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v1.10.10 P2-36: install-api.sh protects active/prev releases and rolls back on failure', async () => {
  const script = await read('scripts/install-api.sh');

  // Static contract checks: prev_target captured before switch; rollback invoked on restart/active/filters failures
  assert.ok(script.includes('prev_target="$(readlink -f "$APP/app" 2>/dev/null || true)"'));
  assert.ok(script.includes('rollback_release || true'));
  assert.ok(script.includes('cleanup_old_releases "$APP/releases" "$release_dir" "$prev_target"'));
  assert.doesNotMatch(script, /tail -n \+4 \| xargs -r rm -rf/);

  const startFn = script.indexOf('switch_app_link() {');
  const endFn = script.indexOf('\nprev_target=""', startFn);
  assert.ok(startFn >= 0 && endFn > startFn);
  const helpersBlock = script.slice(startFn, endFn);

  const dir = await mkdtemp(join(tmpdir(), 'libretv-install-api-'));
  try {
    const releasesDir = join(dir, 'releases');
    await mkdir(releasesDir, { recursive: true });
    const rOld = join(releasesDir, '20260101000001-1');
    const rPrev = join(releasesDir, '20260101000002-2');
    const rMid1 = join(releasesDir, '20260101000003-3');
    const rMid2 = join(releasesDir, '20260101000004-4');
    const rCurr = join(releasesDir, '20260101000005-5');
    for (const r of [rOld, rPrev, rMid1, rMid2, rCurr]) {
      await mkdir(r, { recursive: true });
    }

    // Touch mtimes so rOld and rPrev are oldest (would be deleted by naive tail -n +4)
    const cmd = `set -euo pipefail
APP="$1"
${helpersBlock}
touch -t 202601010101 "$2"
touch -t 202601010102 "$3"
touch -t 202601010103 "$4"
touch -t 202601010104 "$5"
touch -t 202601010105 "$6"
cleanup_old_releases "$APP/releases" "$6" "$3"`;
    await execFileAsync('bash', ['-c', cmd, '_', dir, rOld, rPrev, rMid1, rMid2, rCurr]);

    // rPrev and rCurr MUST survive; rOld MUST be removed
    await access(rPrev);
    await access(rCurr);
    await assert.rejects(access(rOld));

    // Verify rollback_release switches $APP/app back to prev_target, restarts, and verifies /api/v1/filters
    const rbStart = script.indexOf('rollback_release() {');
    const rbEnd = script.indexOf('\nif ! systemctl restart libretv-api', rbStart);
    assert.ok(rbStart >= 0 && rbEnd > rbStart);
    const rbBlock = script.slice(rbStart, rbEnd);

    const appLink = join(dir, 'app');
    await symlink(rCurr, appLink);
    const binDir = join(dir, 'bin');
    await mkdir(binDir, { recursive: true });
    const logFile = join(dir, 'calls.log');

    await writeFile(join(binDir, 'systemctl'), `#!/usr/bin/env bash\necho "systemctl $*" >> "${logFile}"\nexit 0\n`, 'utf8');
    await writeFile(join(binDir, 'curl'), `#!/usr/bin/env bash\necho "curl $*" >> "${logFile}"\nprintf '200'\n`, 'utf8');
    // BSD mv (macOS) does not support GNU -T; shim it only for symlink-swap in the test harness.
    await writeFile(
      join(binDir, 'mv'),
      `#!/usr/bin/env bash\nif [ "$1" = "-Tf" ]; then\n  shift\n  /bin/rm -f "$2"\n  exec /bin/mv -f "$1" "$2"\nfi\nexec /bin/mv "$@"\n`,
      'utf8'
    );
    await execFileAsync('chmod', ['+x', join(binDir, 'systemctl'), join(binDir, 'curl'), join(binDir, 'mv')]);

    await execFileAsync('bash', [
      '-c',
      `set -euo pipefail
export PATH="$1:$PATH"
APP="$2"
prev_target="$3"
check_host="127.0.0.1"
port="8787"
api_key="test-key-not-real"
${helpersBlock}
${rbBlock}
rollback_release`,
      '_',
      binDir,
      dir,
      rPrev,
    ]);

    const targetAfter = await readlink(appLink);
    assert.equal(targetAfter, rPrev, 'rollback_release must restore $APP/app symlink to prev_target');
    const calls = await readFile(logFile, 'utf8');
    assert.match(calls, /systemctl restart libretv-api/);
    assert.match(calls, /\/api\/v1\/filters/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v1.10.10 P2-37: libretv-update.sh merges exact REMOTE_HEAD and resolves HOST safely in health_check', async () => {
  const script = await read('scripts/libretv-update.sh');

  assert.match(script, /git_cmd merge --ff-only "\$REMOTE_HEAD"/);
  assert.doesNotMatch(script, /git_cmd pull --ff-only/);

  const hcStart = script.indexOf('health_check() {');
  const hcEnd = script.indexOf('\nrollback()', hcStart);
  assert.ok(hcStart >= 0 && hcEnd > hcStart);
  const hcBlock = script.slice(hcStart, hcEnd);

  const dir = await mkdtemp(join(tmpdir(), 'libretv-update-host-'));
  try {
    const binDir = join(dir, 'bin');
    await mkdir(binDir, { recursive: true });
    const urlLog = join(dir, 'urls.log');
    await writeFile(
      join(binDir, 'curl'),
      `#!/usr/bin/env bash
last="\${@: -1}"
echo "$last" >> "${urlLog}"
case "$last" in
  */api/auth/status) printf '200' ;;
  */server.mjs) printf '404' ;;
  */proxy/*) printf '401' ;;
  *) printf '500' ;;
esac`,
      'utf8'
    );
    await execFileAsync('chmod', ['+x', join(binDir, 'curl')]);

    const cases = [
      ['# no host\n', 'http://127.0.0.1:8080/api/auth/status'],
      ['HOST=0.0.0.0\n', 'http://127.0.0.1:8080/api/auth/status'],
      ['HOST=::\n', 'http://127.0.0.1:8080/api/auth/status'],
      ['HOST="[::]"\n', 'http://127.0.0.1:8080/api/auth/status'],
      ['  export HOST = "100.64.0.10"  \n', 'http://100.64.0.10:8080/api/auth/status'],
      ["HOST='::1'\n", 'http://[::1]:8080/api/auth/status'],
    ];

    for (const [envContent, expectedUrl] of cases) {
      await writeFile(urlLog, '', 'utf8');
      const envFile = join(dir, 'libretv.env');
      await writeFile(envFile, envContent, 'utf8');
      await execFileAsync('bash', [
        '-c',
        `set -euo pipefail
export PATH="$1:$PATH"
ENV_FILE="$2"
PORT="8080"
log() { :; }
${hcBlock}
health_check`,
        '_',
        binDir,
        envFile,
      ]);
      const logged = (await readFile(urlLog, 'utf8')).trim().split('\n');
      assert.equal(logged[0], expectedUrl, `env=${JSON.stringify(envContent)}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
