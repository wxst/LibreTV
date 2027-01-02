#!/usr/bin/env bash
# Zero-dependency safe daily updater for LibreTV VPS deployments.
# Checks origin/<branch> (current branch or UPDATE_BRANCH), runs syntax preflight,
# restarts systemd service, verifies /api/auth/status, and rolls back automatically on failure.
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/LibreTV}"
APP_USER="${APP_USER:-libretv}"
APP_GROUP="${APP_GROUP:-libretv}"
SERVICE_NAME="${SERVICE_NAME:-libretv}"
ENV_FILE="${ENV_FILE:-/etc/libretv.env}"
LOCK_FILE="${LOCK_FILE:-/run/lock/libretv-update.lock}"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"

log() {
  printf '[libretv-update] %s\n' "$*"
}

if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  log "ERROR: node binary not found" >&2
  exit 1
fi

if [ ! -d "$APP_DIR/.git" ]; then
  log "ERROR: $APP_DIR is not a git repository" >&2
  exit 1
fi

lock_dir="$(dirname "$LOCK_FILE")"
if [ ! -d "$lock_dir" ]; then
  log "ERROR: lock directory $lock_dir does not exist" >&2
  exit 1
fi

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  log "Another update is already running; skipping."
  exit 0
fi

# Read PORT from ENV_FILE without sourcing secrets into the shell.
if [ -z "${PORT:-}" ] && [ -f "$ENV_FILE" ]; then
  PORT="$(sed -nE 's/^[[:space:]]*(export[[:space:]]+)?PORT[[:space:]]*=[[:space:]]*//p' "$ENV_FILE" | head -n 1 | tr -d '\r' || true)"
  PORT="${PORT%"${PORT##*[![:space:]]}"}"
  if [[ "$PORT" =~ ^\"(.*)\"$ ]] || [[ "$PORT" =~ ^\'(.*)\'$ ]]; then
    PORT="${BASH_REMATCH[1]}"
  fi
fi
if ! [[ "${PORT:-}" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$PORT" -gt 65535 ]; then
  PORT="8080"
fi

git_cmd() {
  git -c safe.directory="$APP_DIR" -C "$APP_DIR" "$@"
}

restore_ownership() {
  if [ "$(id -u)" = "0" ] && getent group "$APP_GROUP" >/dev/null 2>&1; then
    chown -R "root:$APP_GROUP" "$APP_DIR"
    chmod -R u=rwX,g=rX,o=rX "$APP_DIR"
  fi
}

syntax_check() {
  local file
  for file in \
    "$APP_DIR"/server.mjs \
    "$APP_DIR"/server-api/*.mjs \
    "$APP_DIR/js/customer_site.js" \
    "$APP_DIR/js/hls-ad-filter.js" \
    "$APP_DIR/js/search-filter.js" \
    "$APP_DIR/js/douban-filter.js"; do
    [ -f "$file" ] || continue
    "$NODE_BIN" --check "$file"
  done
}

health_check() {
  local check_host="${HOST:-}"
  if [ -z "$check_host" ] && [ -f "$ENV_FILE" ]; then
    check_host="$(sed -nE 's/^[[:space:]]*(export[[:space:]]+)?HOST[[:space:]]*=[[:space:]]*//p' "$ENV_FILE" | head -n 1 | tr -d '\r' || true)"
    check_host="${check_host%"${check_host##*[![:space:]]}"}"
    if [[ "$check_host" =~ ^\"(.*)\"$ ]] || [[ "$check_host" =~ ^\'(.*)\'$ ]]; then
      check_host="${BASH_REMATCH[1]}"
    fi
  fi
  if [ -z "$check_host" ] || [ "$check_host" = "0.0.0.0" ] || [ "$check_host" = "::" ] || [ "$check_host" = "[::]" ]; then
    check_host="127.0.0.1"
  elif [[ "$check_host" == *:* ]] && [[ "$check_host" != \[*\] ]]; then
    check_host="[${check_host}]"
  fi
  local base="http://${check_host}:${PORT}"
  local url="${base}/api/auth/status"
  local attempt code
  local ok=0
  for attempt in $(seq 1 15); do
    code="$(curl -s -o /dev/null -w '%{http_code}' -m 3 "$url" || true)"
    if [ "$code" = "200" ]; then
      ok=1
      break
    fi
    sleep 1
  done
  if [ "$ok" -ne 1 ]; then
    log "ERROR: health check failed for $url (last HTTP status: ${code:-none})" >&2
    return 1
  fi

  local check_path expected actual
  for check_path in "/server.mjs:404" "/proxy/https%3A%2F%2Fexample.com:401"; do
    expected="${check_path#*:}"
    check_path="${check_path%%:*}"
    actual="$(curl -s -o /dev/null -w '%{http_code}' -m 5 "${base}${check_path}" || true)"
    if [ "$actual" != "$expected" ]; then
      log "ERROR: smoke check failed for ${base}${check_path} (HTTP ${actual:-none}, expected $expected)" >&2
      return 1
    fi
  done
  return 0
}

rollback() {
  local prev_head="$1"
  local restart_service="$2"
  log "Rolling back to $prev_head" >&2
  git_cmd reset --hard "$prev_head"
  restore_ownership
  if [ "$restart_service" = "1" ]; then
    if ! systemctl restart "$SERVICE_NAME"; then
      log "CRITICAL: rollback restart of $SERVICE_NAME failed" >&2
      exit 1
    fi
    if ! health_check; then
      log "CRITICAL: rollback health check failed after restarting $SERVICE_NAME" >&2
      exit 1
    fi
  fi
}

if [ -n "$(git_cmd status --porcelain)" ]; then
  log "Working tree in $APP_DIR is dirty; skipping update."
  exit 0
fi

BRANCH="${UPDATE_BRANCH:-$(git_cmd branch --show-current || true)}"
if [ -z "$BRANCH" ]; then
  log "Detached HEAD (or no current branch) and UPDATE_BRANCH is unset; skipping update."
  exit 0
fi
if [[ "$BRANCH" == -* ]] || [[ "$BRANCH" =~ [[:space:]] ]] || ! git check-ref-format --branch "$BRANCH" >/dev/null 2>&1; then
  log "ERROR: invalid branch name: $BRANCH" >&2
  exit 1
fi

git_cmd fetch --quiet origin "+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}"

LOCAL_HEAD="$(git_cmd rev-parse HEAD)"
REMOTE_HEAD="$(git_cmd rev-parse "refs/remotes/origin/${BRANCH}")"

if [ "$LOCAL_HEAD" = "$REMOTE_HEAD" ]; then
  log "Already up to date on ${BRANCH} (${LOCAL_HEAD:0:7})."
  exit 0
fi

PREV_HEAD="$LOCAL_HEAD"
log "Updating $APP_DIR (${BRANCH}): ${PREV_HEAD:0:7} -> ${REMOTE_HEAD:0:7}"

if ! git_cmd merge --ff-only "$REMOTE_HEAD"; then
  log "ERROR: git merge --ff-only ${REMOTE_HEAD:0:7} failed; leaving running service untouched." >&2
  exit 1
fi

restore_ownership

if ! syntax_check; then
  log "ERROR: syntax preflight failed after pull." >&2
  rollback "$PREV_HEAD" 0
  exit 1
fi

if ! systemctl restart "$SERVICE_NAME"; then
  log "ERROR: systemctl restart $SERVICE_NAME failed." >&2
  rollback "$PREV_HEAD" 1
  exit 1
fi

if ! health_check; then
  rollback "$PREV_HEAD" 1
  exit 1
fi

log "Update succeeded (${REMOTE_HEAD:0:7})."
