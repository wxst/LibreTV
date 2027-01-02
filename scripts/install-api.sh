#!/usr/bin/env bash
# 由 deploy-api.sh 在服务器上以 root 运行：安装到 /opt/libretv-api，配置在 /etc/libretv-api.env。
set -euo pipefail

NODE_VERSION=v22.23.5
APP=/opt/libretv-api
CONF=/etc/libretv-api.env
SERVICE=/etc/systemd/system/libretv-api.service
src="$(cd "$(dirname "$0")/.." && pwd)"

IFS= read -r host; IFS= read -r port

case "$(uname -m)" in
  x86_64) arch=x64; sum=c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1 ;;
  aarch64) arch=arm64; sum=8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3 ;;
  *) echo "不支持的架构：$(uname -m)" >&2; exit 1 ;;
esac

# Node 只装在自己的目录里，不影响系统
mkdir -p "$APP"
if [ "$("$APP/node/bin/node" -v 2>/dev/null || true)" != "$NODE_VERSION" ]; then
  echo "下载 Node $NODE_VERSION …"
  archive="$src/node.tar.gz"
  curl -fsSL --retry 2 -o "$archive" "https://registry.npmmirror.com/-/binary/node/$NODE_VERSION/node-$NODE_VERSION-linux-$arch.tar.gz"
  echo "$sum  $archive" | sha256sum -c --quiet -
  rm -rf "$APP/node"
  mkdir "$APP/node"
  tar xzf "$archive" -C "$APP/node" --strip-components=1 --no-same-owner
fi

release_dir="$APP/releases/$(date -u +%Y%m%d%H%M%S)-$$"
mkdir -p "$release_dir"
cp -r "$src/package.json" "$src/server-api" "$src/js" "$release_dir/"
chmod -R u=rwX,go=rX "$release_dir"
# 兼容旧版目录部署：若 $APP/app 还是普通目录，先迁入 releases/ 再切成软链
if [ -d "$APP/app" ] && [ ! -L "$APP/app" ]; then
  legacy_dir="$APP/releases/legacy-$(date -u +%Y%m%d%H%M%S)"
  mv "$APP/app" "$legacy_dir"
  ln -s "$legacy_dir" "$APP/app"
fi

switch_app_link() {
  local target="$1"
  ln -sfn "$target" "$APP/app.next"
  mv -Tf "$APP/app.next" "$APP/app"
}

cleanup_old_releases() {
  local releases_dir="$1" keep_current="$2" keep_prev="${3:-}"
  [ -d "$releases_dir" ] || return 0
  local cur_canon prev_canon entry entry_canon
  cur_canon="$(readlink -f "$keep_current" 2>/dev/null || printf '%s' "$keep_current")"
  prev_canon=""
  if [ -n "$keep_prev" ]; then
    prev_canon="$(readlink -f "$keep_prev" 2>/dev/null || printf '%s' "$keep_prev")"
  fi
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    entry_canon="$(readlink -f "$entry" 2>/dev/null || printf '%s' "$entry")"
    if [ "$entry_canon" = "$cur_canon" ] || { [ -n "$prev_canon" ] && [ "$entry_canon" = "$prev_canon" ]; }; then
      continue
    fi
    rm -rf "$entry"
  done < <(ls -1dt "$releases_dir"/* 2>/dev/null | tail -n +4 || true)
}

prev_target=""
if [ -L "$APP/app" ]; then
  prev_target="$(readlink -f "$APP/app" 2>/dev/null || true)"
fi

# 没传的设置沿用原来的；API_KEY 只在第一次生成；保留其他自定义配置行、注释与空行
old() {
  local val
  [ -f "$CONF" ] || return 0
  val="$(sed -nE "s/^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=[[:space:]]*//p" "$CONF" | head -1 | tr -d '\r' || true)"
  if [[ "$val" =~ ^\"(.*)\"$ ]] || [[ "$val" =~ ^\'(.*)\'$ ]]; then
    val="${BASH_REMATCH[1]}"
  fi
  printf '%s' "$val"
}

merge_env_file() {
  local conf_file="$1" out_file="$2" api_key="$3" host="$4" port="$5"
  local saw_api_key=0 saw_host=0 saw_port=0 line key
  {
    if [ -f "$conf_file" ]; then
      while IFS= read -r line || [ -n "$line" ]; do
        line="${line%$'\r'}"
        if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*= ]]; then
          key="${BASH_REMATCH[2]}"
          case "$key" in
            API_KEY)
              if [ "$saw_api_key" -eq 0 ]; then
                printf 'API_KEY=%s\n' "$api_key"
                saw_api_key=1
              fi
              continue
              ;;
            HOST)
              if [ "$saw_host" -eq 0 ]; then
                printf 'HOST=%s\n' "$host"
                saw_host=1
              fi
              continue
              ;;
            PORT)
              if [ "$saw_port" -eq 0 ]; then
                printf 'PORT=%s\n' "$port"
                saw_port=1
              fi
              continue
              ;;
          esac
        fi
        printf '%s\n' "$line"
      done < "$conf_file"
    fi
    [ "$saw_api_key" -eq 1 ] || printf 'API_KEY=%s\n' "$api_key"
    [ "$saw_host" -eq 1 ] || printf 'HOST=%s\n' "$host"
    [ "$saw_port" -eq 1 ] || printf 'PORT=%s\n' "$port"
  } > "$out_file"
}

api_key="$(old API_KEY)"
[ -n "$api_key" ] || api_key="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
host="${host:-$(old HOST)}"; host="${host:-127.0.0.1}"
port="${port:-$(old PORT)}"; port="${port:-8787}"
umask 077
merge_env_file "$CONF" "$CONF.new" "$api_key" "$host" "$port"
chmod 600 "$CONF.new"
mv "$CONF.new" "$CONF"

cat > "$SERVICE" <<UNIT
[Unit]
Description=LibreTV on-demand API
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
EnvironmentFile=$CONF
ExecStart=$APP/node/bin/node $APP/app/server-api/standalone.mjs
DynamicUser=yes
Restart=always
RestartSec=5
MemoryMax=300M
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
UNIT
chmod 644 "$SERVICE"
systemctl daemon-reload
systemctl enable -q libretv-api

switch_app_link "$release_dir"

check_host="$host"
if [ "$check_host" = "0.0.0.0" ] || [ "$check_host" = "::" ]; then
  check_host="127.0.0.1"
fi

rollback_release() {
  if [ -z "${prev_target:-}" ] || [ ! -d "$prev_target" ]; then
    echo "⚠ 无可回滚的历史版本（prev_target=${prev_target:-none}）" >&2
    return 1
  fi
  echo "↻ 回滚 \$APP/app 到上一个版本：$prev_target" >&2
  switch_app_link "$prev_target"
  if ! systemctl restart libretv-api; then
    echo "✗ 回滚重启 libretv-api 失败" >&2
    return 1
  fi
  local rb_code rb_filters
  for _ in $(seq 20); do
    rb_code="$(curl -s -o /dev/null -w '%{http_code}' -m 2 "http://$check_host:$port/api/v1" || true)"
    if [ "$rb_code" = "401" ] || [ "$rb_code" = "200" ]; then
      break
    fi
    sleep 1
  done
  if ! systemctl is-active --quiet libretv-api; then
    echo "✗ 回滚后 libretv-api 未处于 active 状态" >&2
    return 1
  fi
  rb_filters="$(printf 'header = "X-API-Key: %s"\n' "$api_key" | curl -s -K - -o /dev/null -w '%{http_code}' -m 5 "http://$check_host:$port/api/v1/filters" || true)"
  if [ "$rb_filters" = "200" ]; then
    echo "✓ 回滚验证成功：/api/v1/filters HTTP 200" >&2
    return 0
  fi
  echo "✗ 回滚后 /api/v1/filters：HTTP ${rb_filters:-none}（预期 200）" >&2
  return 1
}

if ! systemctl restart libretv-api; then
  echo "✗ systemctl restart libretv-api 失败" >&2
  rollback_release || true
  exit 1
fi

echo '== 自检'
# 等待服务就绪（未鉴权 GET /api/v1 按设计返回 401，收到 401 或 200 即表示已开始监听），最多等 20 秒
for _ in $(seq 20); do
  code="$(curl -s -o /dev/null -w '%{http_code}' -m 2 "http://$check_host:$port/api/v1" || true)"
  if [ "$code" = "401" ] || [ "$code" = "200" ]; then
    break
  fi
  sleep 1
done
if ! systemctl is-active --quiet libretv-api; then
  journalctl -u libretv-api -n 20 --no-pager >&2 || true
  rollback_release || true
  exit 1
fi
filters_code="$(printf 'header = "X-API-Key: %s"\n' "$api_key" | curl -s -K - -o /dev/null -w '%{http_code}' -m 5 "http://$check_host:$port/api/v1/filters" || true)"
if [ "$filters_code" = "200" ]; then
  echo "✓ /api/v1/filters：HTTP 200"
else
  echo "✗ /api/v1/filters：HTTP ${filters_code:-none}（预期 200）" >&2
  rollback_release || true
  exit 1
fi

cleanup_old_releases "$APP/releases" "$release_dir" "$prev_target"
check() {
  printf 'header = "Authorization: Bearer %s"\n' "$api_key" | curl -sS -K - -m 25 -G "http://$check_host:$port/api/v1/play" --data-urlencode "title=$1" || true
}
for title in 流浪地球2 肖申克的救赎 疯狂动物城2; do
  result="$(check "$title")"
  case "$result" in
    *'"verified":true'*) echo "✓ $title：能播放，播放列表已处理" ;;
    *'"verified":false'*) echo "△ $title：找得到，但这台服务器取不到播放列表" ;;
    *) echo "✗ $title：$(printf '%s' "$result" | head -c 300)" ;;
  esac
done
journalctl -u libretv-api --since '-60s' --no-pager -o cat | grep 资源站 | tail -1 || true
echo "服务地址：http://$host:$port/api/v1"
echo "查看 key：sudo grep ^API_KEY $CONF"
