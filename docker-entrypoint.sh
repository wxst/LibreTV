#!/bin/sh
set -eu

if [ -n "${PROXY_URL:-}" ]; then
  proxy_entry="$(node -e '
const raw = process.env.PROXY_URL || "";
const unsafeRe = /[\s\x00-\x1f\x7f]/;
const fail = (msg) => { process.stderr.write(msg + "\n"); process.exit(1); };
const percentDecode = (input) => {
  if (!input.includes("%")) return input;
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    if (input[i] === "%" && i + 2 < input.length) {
      const hex = input.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        const code = parseInt(hex, 16);
        if (code <= 0x20 || code === 0x7f) return null;
        out += String.fromCharCode(code);
        i += 2;
        continue;
      }
    }
    out += input[i];
  }
  return out;
};

if (unsafeRe.test(raw)) fail("Invalid PROXY_URL");
const schemeIdx = raw.indexOf("://");
if (schemeIdx <= 0) fail("Invalid PROXY_URL, expected protocol://[user:pass@]host:port");

const protocol = raw.slice(0, schemeIdx).toLowerCase();
if (!["http", "socks4", "socks5"].includes(protocol)) fail("Unsupported PROXY_URL protocol");

const rest = raw.slice(schemeIdx + 3);
let userinfo = "";
let hostport = "";
if (rest.includes("@")) {
  const lastAt = rest.lastIndexOf("@");
  const suffix = rest.slice(lastAt + 1);
  const hostportCand = suffix.split(/[/?#]/, 1)[0];
  if (hostportCand.includes(":")) {
    userinfo = rest.slice(0, lastAt);
    hostport = hostportCand;
  } else {
    const authority = rest.split(/[/?#]/, 1)[0];
    const authAt = authority.lastIndexOf("@");
    if (authAt >= 0) {
      userinfo = authority.slice(0, authAt);
      hostport = authority.slice(authAt + 1);
    } else {
      hostport = authority;
    }
  }
} else {
  hostport = rest.split(/[/?#]/, 1)[0];
}

let proxyUser = "";
let proxyPass = "";
if (userinfo) {
  const colonIdx = userinfo.indexOf(":");
  const rawUser = colonIdx >= 0 ? userinfo.slice(0, colonIdx) : userinfo;
  const rawPass = colonIdx >= 0 ? userinfo.slice(colonIdx + 1) : "";
  const decodedUser = percentDecode(rawUser);
  const decodedPass = percentDecode(rawPass);
  if (decodedUser === null || decodedPass === null || unsafeRe.test(decodedUser) || unsafeRe.test(decodedPass)) {
    fail("Invalid PROXY_URL credentials");
  }
  proxyUser = decodedUser;
  proxyPass = decodedPass;
}

let portText = "";
if (hostport.startsWith("[")) {
  const closeIdx = hostport.indexOf("]:");
  if (closeIdx > 0) portText = hostport.slice(closeIdx + 2);
} else {
  const colonIdx = hostport.lastIndexOf(":");
  if (colonIdx > 0 && hostport.indexOf(":") === colonIdx) portText = hostport.slice(colonIdx + 1);
}
if (!portText) fail("Invalid PROXY_URL, expected protocol://[user:pass@]host:port");
if (!/^[0-9]+$/.test(portText)) fail("Invalid PROXY_URL port");
const portNum = Number(portText);
if (portNum < 1 || portNum > 65535) fail("Invalid PROXY_URL port");

let parsed;
try {
  parsed = new URL("http://" + hostport);
} catch {
  fail("Invalid PROXY_URL, expected protocol://[user:pass@]host:port");
}
if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
  fail("Invalid PROXY_URL host");
}
const host = parsed.hostname.replace(/^\[|\]$/g, "");
if (!host || unsafeRe.test(host) || /[\[\]/@]/.test(host)) fail("Invalid PROXY_URL host");

const parts = [protocol, host, String(portNum)];
if (proxyUser) {
  parts.push(proxyUser);
  if (proxyPass) parts.push(proxyPass);
}
process.stdout.write(parts.join(" "));
')"

  conf="/tmp/proxychains.conf"
  rm -f "$conf"
  old_umask="$(umask)"
  umask 077
  {
    printf '%s\n' "strict_chain"
    printf '%s\n' "proxy_dns"
    printf '%s\n' "remote_dns_subnet 224"
    printf '%s\n' "tcp_read_time_out 15000"
    printf '%s\n' "tcp_connect_time_out 8000"
    printf '%s\n' "localnet 127.0.0.0/255.0.0.0"
    printf '%s\n' "localnet ::1/128"
    printf '%s\n' "[ProxyList]"
    printf '%s\n' "$proxy_entry"
  } > "$conf"
  umask "$old_umask"

  exec proxychains4 -q -f "$conf" node server.mjs
fi

exec node server.mjs
