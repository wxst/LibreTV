#!/usr/bin/env bash
# 把独立点播 API 部署到自己的 Linux 服务器（在本机运行，借用本机的 SSH 登录）。
#   安装和更新都是：scripts/deploy-api.sh 服务器
# 可选：HOST（监听地址，默认 127.0.0.1）、PORT（默认 8787）。不传就保留服务器上原来的设置。
set -euo pipefail

target="${1:-}"
if [ -z "$target" ]; then sed -n '2,4s/^# \{0,1\}//p' "$0"; exit 1; fi
cd "$(dirname "$0")/.."

if ! git diff --quiet || ! git diff --cached --quiet || [ -n "$(git ls-files --others --exclude-standard)" ]; then
  echo "警告：当前工作区存在未提交改动；git archive HEAD 仅打包已提交的 HEAD 内容。" >&2
fi

stage="$(ssh "$target" 'mktemp -d /tmp/libretv-api.XXXXXX')"
if [[ ! "$stage" =~ ^/tmp/libretv-api\.[A-Za-z0-9_-]+$ ]]; then
  echo "服务器返回了意外的临时目录：$stage" >&2
  exit 1
fi
printf -v stage_q '%q' "$stage"
trap 'ssh "$target" "rm -rf -- $stage_q"' EXIT

git archive HEAD package.json server-api js/customer_site.js js/hls-ad-filter.js js/search-filter.js js/douban-filter.js scripts/install-api.sh |
  ssh "$target" "tar xf - -C $stage_q"
printf '%s\n' "${HOST:-}" "${PORT:-}" |
  ssh "$target" "if [ \$(id -u) = 0 ]; then bash $stage_q/scripts/install-api.sh; else sudo -n bash $stage_q/scripts/install-api.sh; fi"
