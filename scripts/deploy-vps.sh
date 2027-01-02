#!/usr/bin/env bash
# Deploy or upgrade LibreTV on a remote Linux VPS behind Nginx (zero-dependency Node server).
# Usage: [REPO_URL=...] [BRANCH=...] scripts/deploy-vps.sh <ssh-target> [port]
set -euo pipefail

target="${1:-}"
port="${2:-8080}"
repo_url="${REPO_URL:-https://github.com/wxst/LibreTV.git}"
branch="${BRANCH:-main}"

if [ -z "$target" ]; then
  sed -n '2,3s/^# \{0,1\}//p' "$0" >&2
  exit 1
fi

case "$port" in
  ''|*[!0-9]*)
    echo "ERROR: invalid port: $port" >&2
    exit 1
    ;;
esac
if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
  echo "ERROR: port out of range (1-65535): $port" >&2
  exit 1
fi

if [ -z "$repo_url" ] || [[ "$repo_url" =~ [[:space:]] ]] || [[ "$repo_url" == -* ]]; then
  echo "ERROR: invalid REPO_URL: $repo_url" >&2
  exit 1
fi
if [ -z "$branch" ] || [[ "$branch" =~ [[:space:]] ]] || [[ "$branch" == -* ]]; then
  echo "ERROR: invalid BRANCH: $branch" >&2
  exit 1
fi

remote_args="$(printf '%q %q %q' "$port" "$repo_url" "$branch")"
ssh "$target" "if [ \"\$(id -u)\" = 0 ]; then bash -s -- $remote_args; else sudo -n bash -s -- $remote_args; fi" <<'REMOTE_EOF'
set -euo pipefail

PORT="$1"
REPO_URL="${2:-https://github.com/wxst/LibreTV.git}"
BRANCH="${3:-main}"
APP_DIR="/opt/LibreTV"
APP_USER="libretv"
APP_GROUP="libretv"
ENV_FILE="/etc/libretv.env"
SERVICE_FILE="/etc/systemd/system/libretv.service"
UPDATE_BIN="/usr/local/bin/libretv-update.sh"
UPDATE_SERVICE="/etc/systemd/system/libretv-update.service"
UPDATE_TIMER="/etc/systemd/system/libretv-update.timer"

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "ERROR: node is required on the target VPS" >&2
  exit 1
fi

if ! id -u "$APP_USER" >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin "$APP_USER"
fi

# Build /etc/libretv.env preserving existing auth/runtime settings (never echoes values).
tmp_env="$(mktemp /etc/libretv.env.XXXXXX)"
tmp_keys="$(mktemp /tmp/libretv-keys.XXXXXX)"
trap 'rm -f "$tmp_env" "$tmp_keys"' EXIT
"$NODE_BIN" - "$ENV_FILE" "$SERVICE_FILE" "$PORT" "$tmp_env" > "$tmp_keys" <<'NODE_EOF'
const fs = require('node:fs');

const [envFile, serviceFile, port, outFile] = process.argv.slice(2);
const ALLOWED_KEYS = [
  'PASSWORD_HASH',
  'PASSWORD',
  'API_KEY',
  'REQUEST_TIMEOUT',
  'PROXY_IDLE_TIMEOUT',
  'PROXY_URL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'BLOCKED_HOSTS',
  'BLOCKED_IP_PREFIXES',
  'FILTERED_HEADERS',
  'API_V1_MAX_CONCURRENT',
  'COOKIE_SECURE',
  'STEALTH_MODE',
  'SESSION_SECRET',
  'TRUST_PROXY',
  'CORS_ORIGIN',
  'PROXY_RATE_LIMIT',
  'PROXY_MAX_BYTES',
  'MAX_RETRIES',
  'CACHE_MAX_AGE',
  'DEBUG',
  'USER_AGENT',
];
const allowed = new Set(ALLOWED_KEYS);
const managed = new Set(['HOST', 'PORT']);
const unknownKeys = new Set();
const values = new Map();

function parseSystemdTokens(input) {
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i])) i++;
    if (i >= input.length) break;
    let tok = '';
    let quote = null;
    while (i < input.length) {
      const ch = input[i];
      if (quote) {
        if (ch === '\\' && i + 1 < input.length) {
          tok += input[i + 1];
          i += 2;
        } else if (ch === quote) {
          quote = null;
          i++;
        } else {
          tok += ch;
          i++;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
      } else if (/\s/.test(ch)) {
        break;
      } else if (ch === '\\' && i + 1 < input.length) {
        tok += input[i + 1];
        i += 2;
      } else {
        tok += ch;
        i++;
      }
    }
    if (tok) tokens.push(tok);
  }
  return tokens;
}

function unquoteEnvValue(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"') {
    let out = '';
    for (let i = 1; i < trimmed.length - 1; i++) {
      if (trimmed[i] === '\\' && i + 1 < trimmed.length - 1) {
        out += trimmed[i + 1];
        i++;
      } else {
        out += trimmed[i];
      }
    }
    return out;
  }
  if (trimmed.length >= 2 && trimmed[0] === "'" && trimmed[trimmed.length - 1] === "'") {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function formatEnvValue(val) {
  if (/[\s"'#\\$]/.test(val)) {
    return '"' + val.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  }
  return val;
}

function assignIfAllowed(key, val) {
  if (allowed.has(key)) {
    if (val !== '') {
      values.set(key, val);
    }
    return;
  }
  if (!managed.has(key)) {
    unknownKeys.add(key);
  }
}

// Lower precedence: existing systemd Environment= lines
if (fs.existsSync(serviceFile)) {
  const content = fs.readFileSync(serviceFile, 'utf8');
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^\s*Environment=(.*)$/);
    if (!match) continue;
    for (const token of parseSystemdTokens(match[1])) {
      const eq = token.indexOf('=');
      if (eq <= 0) continue;
      assignIfAllowed(token.slice(0, eq), token.slice(eq + 1));
    }
  }
}

// Higher precedence: existing /etc/libretv.env
if (fs.existsSync(envFile)) {
  const content = fs.readFileSync(envFile, 'utf8');
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = unquoteEnvValue(trimmed.slice(eq + 1));
    assignIfAllowed(key, val);
  }
}

const lines = [];
const preserved = [];
for (const key of ALLOWED_KEYS) {
  if (!values.has(key)) continue;
  lines.push(`${key}=${formatEnvValue(values.get(key))}`);
  preserved.push(key);
}
lines.push('HOST=127.0.0.1');
lines.push(`PORT=${port}`);
fs.writeFileSync(outFile, lines.join('\n') + '\n', { mode: 0o600 });
if (unknownKeys.size > 0) {
  process.stderr.write(`WARN: ignoring unknown env keys: ${Array.from(unknownKeys).sort().join(', ')}\n`);
}
process.stdout.write(preserved.join(','));
NODE_EOF
preserved_keys="$(cat "$tmp_keys")"
rm -f "$tmp_keys"

if [ -f "$ENV_FILE" ]; then
  prev_host="$(sed -nE 's/^[[:space:]]*HOST[[:space:]]*=[[:space:]]*//p' "$ENV_FILE" | tail -n 1 | tr -d '\r' | sed -E "s/^[\"'](.*)[\"']$/\1/" || true)"
  if [ -n "$prev_host" ] && [ "$prev_host" != "127.0.0.1" ]; then
    echo "WARN: overriding previous HOST=$prev_host in $ENV_FILE with 127.0.0.1" >&2
  fi
fi

chown root:root "$tmp_env"
chmod 0600 "$tmp_env"
mv "$tmp_env" "$ENV_FILE"
trap - EXIT
echo "Configured $ENV_FILE (0600 root:root; preserved: ${preserved_keys:-none})"

# Ensure safe.directory is configured system-wide for /opt/LibreTV so root/libretv runs work cleanly.
if ! git config --system --get-all safe.directory 2>/dev/null | grep -Fxq "$APP_DIR"; then
  git config --system --add safe.directory "$APP_DIR"
fi

if [ -d "$APP_DIR/.git" ]; then
  git -c safe.directory="$APP_DIR" -C "$APP_DIR" remote set-url origin -- "$REPO_URL"
  git -c safe.directory="$APP_DIR" -C "$APP_DIR" fetch --quiet origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
  if git -c safe.directory="$APP_DIR" -C "$APP_DIR" show-ref --verify --quiet "refs/heads/$BRANCH"; then
    git -c safe.directory="$APP_DIR" -C "$APP_DIR" checkout -q "$BRANCH"
    git -c safe.directory="$APP_DIR" -C "$APP_DIR" merge --ff-only "refs/remotes/origin/$BRANCH"
  else
    git -c safe.directory="$APP_DIR" -C "$APP_DIR" checkout -q -b "$BRANCH" "refs/remotes/origin/$BRANCH"
  fi
else
  mkdir -p "$(dirname "$APP_DIR")"
  git clone --branch "$BRANCH" --single-branch -- "$REPO_URL" "$APP_DIR"
fi

# Zero-dependency server.mjs: remove obsolete node_modules if present.
if [ -d "$APP_DIR/node_modules" ]; then
  rm -rf "$APP_DIR/node_modules"
  echo "Removed obsolete $APP_DIR/node_modules"
fi

chown -R root:"$APP_GROUP" "$APP_DIR"
chmod -R u=rwX,g=rX,o=rX "$APP_DIR"

# Install repo-managed daily updater script.
install -m 0755 "$APP_DIR/scripts/libretv-update.sh" "$UPDATE_BIN"

cat > "$SERVICE_FILE" <<UNIT
[Unit]
Description=LibreTV Node.js server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$APP_USER
Group=$APP_GROUP
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN $APP_DIR/server.mjs
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=

[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 "$SERVICE_FILE"

cat > "$UPDATE_SERVICE" <<UNIT
[Unit]
Description=LibreTV daily safe updater
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$UPDATE_BIN
UNIT
chmod 0644 "$UPDATE_SERVICE"

cat > "$UPDATE_TIMER" <<UNIT
[Unit]
Description=Run LibreTV daily safe updater

[Timer]
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
UNIT
chmod 0644 "$UPDATE_TIMER"

systemctl daemon-reload
systemctl enable -q libretv libretv-update.timer
systemctl start libretv-update.timer
systemctl restart libretv

# Wait for server to bind before self-check.
status_code=""
for _ in $(seq 1 15); do
  status_code="$(curl -s -o /dev/null -w '%{http_code}' -m 3 "http://127.0.0.1:${PORT}/api/auth/status" || true)"
  if [ "$status_code" = "200" ]; then
    break
  fi
  sleep 1
done

systemctl is-active --quiet libretv || {
  echo "ERROR: libretv service failed to start" >&2
  journalctl -u libretv -n 20 --no-pager >&2 || true
  exit 1
}

failed=0
check_status() {
  local label="$1"
  local path="$2"
  local expected="$3"
  local actual
  actual="$(curl -s -o /dev/null -w '%{http_code}' -m 5 "http://127.0.0.1:${PORT}${path}" || true)"
  if [ "$actual" != "$expected" ]; then
    echo "FAIL: $label ($path) returned HTTP $actual, expected $expected" >&2
    failed=1
  else
    echo "OK: $label ($path) -> HTTP $actual"
  fi
}

check_status "auth status" "/api/auth/status" "200"
check_status "server source blocked" "/server.mjs" "404"
check_status "proxy requires auth" "/proxy/https%3A%2F%2Fexample.com" "401"

root_headers=""
root_body=""
trap 'rm -f "$root_headers" "$root_body"' EXIT
root_headers="$(mktemp)"
root_body="$(mktemp)"
root_code="$(curl -sS -D "$root_headers" -o "$root_body" -w '%{http_code}' -m 5 "http://127.0.0.1:${PORT}/" || true)"
if [ "$root_code" != "200" ]; then
  echo "FAIL: GET / returned HTTP $root_code, expected 200" >&2
  failed=1
elif grep -qi '^x-powered-by:' "$root_headers"; then
  echo "FAIL: GET / leaked X-Powered-By header" >&2
  failed=1
elif ! "$NODE_BIN" - "$root_body" "$ENV_FILE" <<'CHECK_EOF'
const fs = require('node:fs');
const crypto = require('node:crypto');
const [bodyFile, envFile] = process.argv.slice(2);
const body = fs.readFileSync(bodyFile, 'utf8');
const leakPatterns = [
  /window\.__ENV__\.PASSWORD\s*=/i,
  /window\.__ENV__\[['"]PASSWORD(?:_HASH)?['"]\]/i,
  /\{\{PASSWORD\}\}/i,
  /\bPASSWORD_HASH\b/i,
];
if (leakPatterns.some(re => re.test(body))) {
  process.stderr.write('FAIL: GET / leaked unsafe PASSWORD/PASSWORD_HASH placeholder or reference\n');
  process.exit(1);
}
if (fs.existsSync(envFile)) {
  const envText = fs.readFileSync(envFile, 'utf8');
  let secretHash = '';
  let secretPassword = '';
  for (const line of envText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^(?:export\s+)?(PASSWORD_HASH|PASSWORD)\s*=\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    let val = match[2].trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).replace(/\\(.)/g, '$1');
    } else if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
      val = val.slice(1, -1);
    }
    if (key === 'PASSWORD_HASH' && val) {
      secretHash = val;
    } else if (key === 'PASSWORD' && val) {
      secretPassword = val;
    }
  }
  const lowerBody = body.toLowerCase();
  if (secretHash && lowerBody.includes(secretHash.toLowerCase())) {
    process.stderr.write('FAIL: GET / body leaked configured PASSWORD_HASH value\n');
    process.exit(1);
  }
  if (!secretHash && secretPassword) {
    const derivedHash = crypto.createHash('sha256').update(secretPassword).digest('hex');
    if (lowerBody.includes(derivedHash)) {
      process.stderr.write('FAIL: GET / body leaked derived PASSWORD_HASH value\n');
      process.exit(1);
    }
  }
}
CHECK_EOF
then
  failed=1
else
  echo "OK: GET / -> HTTP 200 (no X-Powered-By, no env/hash leak)"
fi
rm -f "$root_headers" "$root_body"
trap - EXIT

if [ "$failed" -ne 0 ]; then
  exit 1
fi

echo "Deployment and self-check completed on 127.0.0.1:${PORT}."
REMOTE_EOF
