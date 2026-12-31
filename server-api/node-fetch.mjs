// Node 统一出站请求模块：零 npm 依赖，强制 SSRF 防护（含 DNS 解析与每一跳重定向校验）、支持 HTTP(S)_PROXY / NO_PROXY 与受控解压。
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { combineSignal, parseCsvList } from './http-utils.mjs';
import {
  isPrivateAddress,
  isValidPublicUrl,
  matchesBlockedIpPrefix,
  stripUrlCredentialsAndHash
} from './ssrf.mjs';

export { combineSignal, isPrivateAddress, isValidPublicUrl };

const MAX_BYTES = 12 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_CONTENT_ENCODINGS = 4;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const DEFAULT_BLOCKED_HOSTS = 'localhost,127.0.0.1,0.0.0.0,::1';
const NUMERIC_IP_LITERAL_RE = /^(?:\d+|0x[0-9a-f]+)(?:\.(?:\d+|0x[0-9a-f]+)){0,3}$/i;
const DECODERS = Object.assign(Object.create(null), {
  gzip: zlib.createGunzip,
  'x-gzip': zlib.createGunzip,
  deflate: zlib.createInflate,
  br: zlib.createBrotliDecompress
});

function getAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  return Object.assign(new Error('请求已取消'), { name: 'AbortError', code: 'ERR_CANCELED' });
}

export function createSsrfError(message) {
  const err = new Error(message);
  err.ssrfBlocked = true;
  return err;
}

export function isSsrfError(error, depth = 0) {
  if (!error || typeof error !== 'object' || depth > 6) return false;
  if (error.ssrfBlocked === true) return true;
  if (error.cause && isSsrfError(error.cause, depth + 1)) return true;
  if (Array.isArray(error.errors) && error.errors.some(item => isSsrfError(item, depth + 1))) return true;
  return false;
}

export function isAbortError(error, signal) {
  return Boolean(
    signal?.aborted ||
    error?.name === 'AbortError' ||
    error?.name === 'TimeoutError' ||
    error?.code === 'ABORT_ERR' ||
    error?.code === 'ERR_CANCELED'
  );
}

export function isAllowedTargetUrl(urlString) {
  const blockedHosts = parseCsvList(process.env.BLOCKED_HOSTS, DEFAULT_BLOCKED_HOSTS);
  // 默认不配置 IP 前缀黑名单（由 isPrivateAddress 精确拦私网），避免误伤 Cloudflare 172.64-67.*
  const blockedIpPrefixes = parseCsvList(process.env.BLOCKED_IP_PREFIXES, '');
  return isValidPublicUrl(urlString, { blockedHosts, blockedIpPrefixes });
}

export function shouldBypassProxy(hostname, rawNoProxy = process.env.NO_PROXY || process.env.no_proxy || '') {
  const raw = String(rawNoProxy || '');
  if (!raw) return false;
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return false;
  const hostIsIp = net.isIP(host) !== 0;

  for (const entry of raw.split(',')) {
    let item = entry.trim().toLowerCase();
    if (!item) continue;
    if (item === '*') return true;
    if (item.startsWith('[')) {
      const end = item.indexOf(']');
      if (end === -1) continue;
      const rest = item.slice(end + 1);
      if (rest && !/^:\d+$/.test(rest)) continue;
      item = item.slice(1, end);
    } else {
      const firstColon = item.indexOf(':');
      if (firstColon !== -1 && item.indexOf(':', firstColon + 1) === -1) {
        item = item.slice(0, firstColon);
      }
    }
    item = item.replace(/\.+$/, '');
    if (!item) continue;
    const normalized = item.startsWith('.') ? item.slice(1) : item;
    if (!normalized) continue;
    if (hostIsIp || net.isIP(normalized) !== 0) {
      if (host === normalized) return true;
    } else if (host === normalized || host.endsWith(`.${normalized}`)) {
      return true;
    }
  }
  return false;
}

export function getEnvProxyUrl(targetUrl) {
  const target = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  if (shouldBypassProxy(target.hostname)) return null;
  const raw = target.protocol === 'https:'
    ? (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy)
    : (process.env.HTTP_PROXY || process.env.http_proxy);
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch {
    return null;
  }
}

function buildProxyAuthHeader(proxyUrl) {
  if (!proxyUrl.username && !proxyUrl.password) return null;
  const user = decodeURIComponent(proxyUrl.username || '');
  const pass = decodeURIComponent(proxyUrl.password || '');
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

// 专用 HTTPS CONNECT 隧道 Agent：禁用 keepAlive 与会话缓存，始终向 tls.connect 传递 host 做 IP-SAN/域名校验
class TunnelHttpsAgent extends https.Agent {
  constructor(socket, targetHost, onTlsSocket) {
    super({ keepAlive: false, maxCachedSessions: 0 });
    this.tunnelSocket = socket;
    this.targetHost = targetHost;
    this.onTlsSocket = onTlsSocket;
    this.used = false;
  }

  createConnection(_options, cb) {
    if (this.used) {
      const err = new Error('代理隧道连接已使用');
      if (typeof cb === 'function') cb(err);
      return null;
    }
    this.used = true;
    const tlsSocket = tls.connect({
      socket: this.tunnelSocket,
      host: this.targetHost,
      ...(net.isIP(this.targetHost) ? {} : { servername: this.targetHost })
    });
    // 规避 Node 22.24+/24.24+ 上游回归 (nodejs/node#68144)：
    // 对已连接 CONNECT 隧道调用 tls.connect({ socket }) 时 tlsSocket.connecting 为 false 且会立即发出 ClientHello，
    // 而 TLSWrap.prototype.hasPendingRead 直接窥探底层 TCP 缓冲区，会把抢先到达的 ServerHello 或 TLS 1.3 NewSessionTicket
    // 误判为复用长连接上的脏数据，导致 onSocketNT 以 ECONNRESET (socket hang up) 误杀新建隧道。
    // TunnelHttpsAgent 严格单次使用（keepAlive: false, used = true），永不复用连接，仅在当前实例屏蔽误判。
    if (tlsSocket._handle && typeof tlsSocket._handle.hasPendingRead === 'function') {
      try {
        Object.defineProperty(tlsSocket._handle, 'hasPendingRead', {
          value: () => false,
          configurable: true,
          writable: true
        });
      } catch {
        // 极端运行时若 handle 不可扩展，回退默认行为
      }
    }
    if (typeof this.onTlsSocket === 'function') {
      this.onTlsSocket(tlsSocket);
    }
    return tlsSocket;
  }
}

export function buildDecoderChain(response, encodingHeader) {
  const raw = Array.isArray(encodingHeader) ? encodingHeader.join(',') : String(encodingHeader || '');
  const codings = raw
    .split(',')
    .map(part => part.toLowerCase().trim())
    .filter(part => part && part !== 'identity');
  if (!codings.length) {
    return { stream: response, decoders: [], codings: [], unsupported: null };
  }
  if (codings.length > MAX_CONTENT_ENCODINGS) {
    return { stream: response, decoders: [], codings, unsupported: 'too-many-encodings' };
  }
  const reversed = [...codings].reverse();
  for (const coding of reversed) {
    if (!Object.hasOwn(DECODERS, coding)) {
      return { stream: response, decoders: [], codings, unsupported: coding };
    }
  }
  if (!response) {
    return { stream: null, decoders: [], codings, unsupported: null };
  }
  const decoders = [];
  let stream = response;
  for (const coding of reversed) {
    const decoder = DECODERS[coding]();
    decoders.push(decoder);
    if (stream) {
      stream = stream.pipe(decoder);
    }
  }
  return { stream, decoders, codings, unsupported: null };
}

function destroyResponseStream(response) {
  if (!response) return;
  if (typeof response.destroy === 'function') {
    if (!response.destroyed) response.destroy();
  } else {
    response.resume?.();
  }
}

// 在建立连接时检查解析结果，域名指向内网或命中的 IP 前缀也会被拒绝
export function publicLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  const {
    allowProxychainsDns = Boolean(process.env.PROXY_URL),
    blockedIpPrefixes,
    ...lookupOptions
  } = options || {};
  const normalizedHost = String(hostname || '').trim().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  // 仅允许域名在 proxychains 远程 DNS 模式下豁免 224/8，任何 IP 字面量（含十进制/八进制/十六进制）永不豁免
  const isIpLiteral = net.isIP(normalizedHost) !== 0 || NUMERIC_IP_LITERAL_RE.test(normalizedHost);
  const allowProxychains = Boolean(allowProxychainsDns) && !isIpLiteral;
  const prefixes = Array.isArray(blockedIpPrefixes) ? blockedIpPrefixes : parseCsvList(process.env.BLOCKED_IP_PREFIXES, '');

  dns.lookup(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (
      !addresses.length ||
      addresses.some(item =>
        isPrivateAddress(item.address, { allowProxychainsDns: allowProxychains }) ||
        matchesBlockedIpPrefix(item.address, prefixes)
      )
    ) {
      return callback(createSsrfError('目标地址指向内网，已拒绝'));
    }
    return lookupOptions.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family);
  });
}

export function openSingleUpstreamRequest(targetUrl, { method = 'GET', headers = {}, timeout, signal, registerCleanup, onResponse } = {}) {
  return new Promise((resolve, reject) => {
    let cleanUrl;
    try {
      cleanUrl = stripUrlCredentialsAndHash(targetUrl);
    } catch {
      return reject(createSsrfError('无效的 URL'));
    }
    const rawHost = cleanUrl.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!isAllowedTargetUrl(cleanUrl.href) || isPrivateAddress(rawHost)) {
      return reject(createSsrfError('不允许的地址'));
    }
    if (signal?.aborted) {
      return reject(getAbortError(signal));
    }

    const proxyUrl = getEnvProxyUrl(cleanUrl);
    const hasHeaderTimeout = typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0;
    let settled = false;
    let connectReceived = false;
    let activeReq = null;
    let tunnelReq = null;
    let tunnelSocket = null;
    let tunnelTlsSocket = null;
    let tunnelAgent = null;

    const onHeaderTimeout = () => {
      if (activeReq && !activeReq.destroyed && typeof activeReq.destroy === 'function') {
        activeReq.destroy(Object.assign(new Error(`timeout of ${timeout}ms exceeded`), { code: 'ETIMEDOUT' }));
      }
    };

    const onTunnelTimeout = () => {
      if (tunnelReq && !tunnelReq.destroyed && typeof tunnelReq.destroy === 'function') {
        tunnelReq.destroy(Object.assign(new Error(`timeout of ${timeout}ms exceeded`), { code: 'ETIMEDOUT' }));
      }
    };

    const clearHeaderTimeouts = (() => {
      let cleared = false;
      return () => {
        if (cleared) return;
        cleared = true;
        if (activeReq) {
          activeReq.removeListener?.('timeout', onHeaderTimeout);
          activeReq.setTimeout?.(0);
          activeReq.socket?.setTimeout?.(0);
        }
        if (tunnelReq) {
          tunnelReq.removeListener?.('timeout', onTunnelTimeout);
          tunnelReq.setTimeout?.(0);
        }
        tunnelSocket?.setTimeout?.(0);
        tunnelTlsSocket?.setTimeout?.(0);
      };
    })();

    let transportReleased = false;

    const releaseTransport = () => {
      if (transportReleased) return;
      transportReleased = true;
      clearHeaderTimeouts();
      // 一次性 CONNECT 隧道 Agent（keepAlive: false）无连接池可归还，正常结束后仍显式释放隧道句柄；
      // 直连/普通代理请求不调用 activeReq.destroy()，让底层 socket 正常归还 http(s).globalAgent Keep-Alive 池。
      if (tunnelAgent) {
        if (tunnelTlsSocket && !tunnelTlsSocket.destroyed) tunnelTlsSocket.destroy();
        if (tunnelSocket && !tunnelSocket.destroyed) tunnelSocket.destroy();
        if (tunnelReq && !tunnelReq.destroyed && typeof tunnelReq.destroy === 'function') tunnelReq.destroy();
        tunnelAgent.destroy();
        tunnelAgent = null;
      }
    };

    const destroyTransport = () => {
      if (transportReleased) return;
      clearHeaderTimeouts();
      if (activeReq && !activeReq.destroyed && typeof activeReq.destroy === 'function') activeReq.destroy();
      if (tunnelReq && !tunnelReq.destroyed && typeof tunnelReq.destroy === 'function') tunnelReq.destroy();
      if (tunnelTlsSocket && !tunnelTlsSocket.destroyed) tunnelTlsSocket.destroy();
      if (tunnelSocket && !tunnelSocket.destroyed) tunnelSocket.destroy();
      if (tunnelAgent) {
        tunnelAgent.destroy();
        tunnelAgent = null;
      }
    };

    const finish = fn => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn();
    };

    const fail = err => finish(() => {
      destroyTransport();
      reject(err);
    });

    const onAbort = () => fail(getAbortError(signal));

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const attachRequestHandlers = req => {
      activeReq = req;
      if (typeof registerCleanup === 'function') {
        registerCleanup(destroyTransport);
      }
      if (hasHeaderTimeout && typeof req.setTimeout === 'function') {
        req.setTimeout(timeout, onHeaderTimeout);
      }
      req.on('error', fail);
    };

    const handleResponse = response => {
      if (settled) {
        destroyResponseStream(response);
        destroyTransport();
        return;
      }
      // 上游响应头到达后立即撤除收头阶段超时，后续由调用方流式读取/空闲超时接管
      clearHeaderTimeouts();
      if (typeof onResponse === 'function') {
        finish(() => {
          try {
            resolve(onResponse({ request: activeReq, response, destroyTransport, releaseTransport }));
          } catch (err) {
            destroyResponseStream(response);
            destroyTransport();
            reject(err);
          }
        });
        return;
      }
      finish(() => resolve({ request: activeReq, response, destroyTransport, releaseTransport }));
    };

    // 通过 HTTP(S)_PROXY 出站时目标由代理解析，这里仍已校验目标 URL 与每一跳重定向地址
    if (proxyUrl) {
      const proxyAuth = buildProxyAuthHeader(proxyUrl);
      const proxyTransport = proxyUrl.protocol === 'https:' ? https : http;
      const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80);
      const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/g, '');

      if (cleanUrl.protocol === 'http:') {
        const reqHeaders = { ...headers, Host: cleanUrl.host };
        if (proxyAuth) reqHeaders['Proxy-Authorization'] = proxyAuth;
        const req = proxyTransport.request({
          protocol: proxyUrl.protocol,
          hostname: proxyHost,
          port: proxyPort,
          method,
          path: cleanUrl.href,
          headers: reqHeaders
        }, handleResponse);
        attachRequestHandlers(req);
        req.end();
        return;
      }

      // HTTPS 目标经 HTTP(S) 代理走 CONNECT 隧道：禁用 globalAgent 复用避免污染连接池
      const connectPort = Number(cleanUrl.port) || 443;
      const connectAuthority = `${cleanUrl.hostname}:${connectPort}`;
      const connectHeaders = { Host: connectAuthority };
      if (proxyAuth) connectHeaders['Proxy-Authorization'] = proxyAuth;

      tunnelReq = proxyTransport.request({
        protocol: proxyUrl.protocol,
        hostname: proxyHost,
        port: proxyPort,
        method: 'CONNECT',
        path: connectAuthority,
        headers: connectHeaders,
        agent: false
      });
      if (typeof registerCleanup === 'function') {
        registerCleanup(destroyTransport);
      }
      if (hasHeaderTimeout && typeof tunnelReq.setTimeout === 'function') {
        tunnelReq.setTimeout(timeout, onTunnelTimeout);
      }
      tunnelReq.on('error', fail);
      tunnelReq.on('close', () => {
        if (!settled && !connectReceived) {
          fail(new Error('代理隧道意外关闭'));
        }
      });
      tunnelReq.on('connect', (connectRes, socket, head) => {
        connectReceived = true;
        tunnelReq.removeListener?.('timeout', onTunnelTimeout);
        tunnelReq.setTimeout?.(0);
        tunnelSocket = socket;
        socket.setTimeout?.(0);
        socket.on('error', fail);
        if (settled || signal?.aborted) {
          socket.destroy();
          return;
        }
        if (connectRes.statusCode !== 200) {
          socket.destroy();
          return fail(new Error(`代理隧道建立失败: HTTP ${connectRes.statusCode}`));
        }
        if (head && head.length > 0) {
          socket.unshift(head);
        }
        const targetHost = cleanUrl.hostname.replace(/^\[|\]$/g, '');
        tunnelAgent = new TunnelHttpsAgent(socket, targetHost, tlsSocket => {
          tunnelTlsSocket = tlsSocket;
          tlsSocket.on('error', fail);
        });
        const req = https.request({
          hostname: targetHost,
          port: connectPort,
          method,
          path: `${cleanUrl.pathname}${cleanUrl.search}`,
          headers: { ...headers, Host: cleanUrl.host },
          agent: tunnelAgent
        }, handleResponse);
        attachRequestHandlers(req);
        req.end();
      });
      tunnelReq.end();
      return;
    }

    const transport = cleanUrl.protocol === 'https:' ? https : http;
    // 直连 GET 走 transport.get（与标准请求等价且保持对现有单测 http.get stub 的兼容）
    const req = method === 'GET'
      ? transport.get(cleanUrl, { headers, lookup: publicLookup }, handleResponse)
      : transport.request(cleanUrl, { method, headers, lookup: publicLookup }, handleResponse);
    attachRequestHandlers(req);
    if (method !== 'GET') {
      req.end();
    }
  });
}

export async function fetchUpstreamWithRedirects(initialUrl, {
  method = 'GET',
  headersBuilder,
  timeout,
  signal,
  registerCleanup,
  maxRedirects = MAX_REDIRECTS,
  onFinalResponse
} = {}) {
  let currentUrl;
  try {
    currentUrl = stripUrlCredentialsAndHash(initialUrl);
  } catch {
    throw createSsrfError('无效的 URL');
  }

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (signal?.aborted) {
      throw getAbortError(signal);
    }
    if (!isAllowedTargetUrl(currentUrl.href)) {
      throw createSsrfError(hop === 0 ? '无效的 URL' : '跳转到了不允许的地址');
    }

    const reqHeaders = typeof headersBuilder === 'function'
      ? headersBuilder(currentUrl)
      : (headersBuilder || {});
    const hopUrl = currentUrl.href;
    const result = await openSingleUpstreamRequest(currentUrl, {
      method,
      headers: reqHeaders,
      timeout,
      signal,
      registerCleanup,
      onResponse: typeof onFinalResponse === 'function'
        ? ({ request, response, destroyTransport, releaseTransport }) => {
            const statusCode = Number(response.statusCode) || 0;
            const rawLocation = response.headers?.location;
            if (REDIRECT_STATUSES.has(statusCode) && rawLocation) {
              return { _isRedirect: true, request, response, destroyTransport, releaseTransport, statusCode, rawLocation };
            }
            return onFinalResponse({ request, response, destroyTransport, releaseTransport, statusCode, finalUrl: hopUrl });
          }
        : undefined
    });

    if (typeof onFinalResponse === 'function' && !result?._isRedirect) {
      return result;
    }

    const { response, destroyTransport } = result;
    const statusCode = Number(response.statusCode) || 0;
    const rawLocation = response.headers?.location;

    if (REDIRECT_STATUSES.has(statusCode) && rawLocation) {
      destroyResponseStream(response);
      destroyTransport();

      if (hop >= maxRedirects) {
        throw new Error('跳转次数过多');
      }

      const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
      let nextUrl;
      try {
        nextUrl = stripUrlCredentialsAndHash(new URL(location, currentUrl));
      } catch {
        throw new Error('无效的重定向地址');
      }
      if (!isAllowedTargetUrl(nextUrl.href)) {
        throw createSsrfError('跳转到了不允许的地址');
      }
      currentUrl = nextUrl;
      continue;
    }

    return { ...result, finalUrl: hopUrl, statusCode };
  }

  throw new Error('跳转次数过多');
}

function readUpstreamBufferBody({ response, destroyTransport, releaseTransport, statusCode, finalUrl }, { signal, maxBytes }) {
  if (signal?.aborted) {
    destroyResponseStream(response);
    destroyTransport();
    return Promise.reject(getAbortError(signal));
  }

  if (statusCode !== 200) {
    destroyResponseStream(response);
    destroyTransport();
    return Promise.reject(Object.assign(new Error(`HTTP ${statusCode}`), { status: statusCode }));
  }

  const rawContentLength = Array.isArray(response.headers?.['content-length'])
    ? response.headers['content-length'][0]
    : response.headers?.['content-length'];
  if (rawContentLength !== undefined && String(rawContentLength).trim() !== '') {
    const declaredLength = Number(rawContentLength);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      destroyResponseStream(response);
      destroyTransport();
      return Promise.reject(Object.assign(new Error('内容过大'), { code: 'too_large' }));
    }
  }

  const chain = buildDecoderChain(response, response.headers?.['content-encoding']);
  if (chain.unsupported) {
    destroyResponseStream(response);
    destroyTransport();
    return Promise.reject(new Error(`不支持的内容编码: ${chain.unsupported}`));
  }

  const { stream, decoders } = chain;
  const contentType = String(
    Array.isArray(response.headers?.['content-type'])
      ? response.headers['content-type'][0]
      : (response.headers?.['content-type'] || '')
  );
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let responseEnded = false;

    const destroyAll = () => {
      for (const decoder of decoders) {
        if (!decoder.destroyed) decoder.destroy();
      }
      destroyResponseStream(response);
      destroyTransport();
    };

    const fail = err => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      destroyAll();
      reject(err);
    };

    const onAbort = () => fail(getAbortError(signal));

    if (signal?.aborted) {
      fail(getAbortError(signal));
      return;
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    response.once?.('end', () => { responseEnded = true; });
    response.on('error', fail);
    response.on('aborted', () => fail(new Error('上游响应流中断')));
    for (const decoder of decoders) decoder.on('error', fail);
    if (stream !== response) stream.on('error', fail);

    stream.on('data', chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        fail(Object.assign(new Error('内容过大'), { code: 'too_large' }));
        return;
      }
      chunks.push(chunk);
    });

    stream.on('end', () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      // 正常完整读完响应体时释放传输而非销毁 socket，让直连 socket 正常归还 http(s).globalAgent Keep-Alive 池
      if (stream === response || responseEnded || response.readableEnded) {
        if (typeof releaseTransport === 'function') releaseTransport();
      } else {
        destroyAll();
      }
      resolve({ buffer: Buffer.concat(chunks), contentType, url: finalUrl, status: statusCode });
    });
  });
}

async function readUpstreamTextBody(upstream, options) {
  const { buffer, url } = await readUpstreamBufferBody(upstream, options);
  return { body: buffer.toString('utf8'), url };
}

export async function fetchBinary(url, {
  timeout = 6000,
  accept = 'image/webp,image/jpeg,image/png,*/*',
  referer,
  signal: outerSignal,
  maxBytes = 2 * 1024 * 1024,
  userAgent = USER_AGENT
} = {}) {
  const { signal, cleanup: cleanupSignal } = combineSignal(timeout, outerSignal);
  const cleanups = [];
  const registerCleanup = fn => cleanups.push(fn);
  let succeeded = false;

  try {
    const { buffer, contentType, url: finalUrl, status } = await fetchUpstreamWithRedirects(url, {
      method: 'GET',
      headersBuilder: () => ({
        'User-Agent': userAgent,
        Accept: accept,
        ...(referer ? { Referer: referer } : {})
      }),
      timeout,
      signal,
      registerCleanup,
      onFinalResponse: upstream => readUpstreamBufferBody(upstream, { signal, maxBytes })
    });
    succeeded = true;
    return {
      bytes: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
      contentType,
      url: finalUrl,
      status
    };
  } finally {
    cleanupSignal();
    if (!succeeded) {
      for (const fn of cleanups.splice(0)) {
        fn();
      }
    } else {
      cleanups.length = 0;
    }
  }
}

export async function fetchText(url, {
  timeout,
  accept = '*/*',
  referer,
  signal: outerSignal,
  maxBytes = MAX_BYTES,
  userAgent = USER_AGENT
} = {}) {
  const { signal, cleanup: cleanupSignal } = combineSignal(timeout, outerSignal);
  const cleanups = [];
  const registerCleanup = fn => cleanups.push(fn);
  let succeeded = false;

  try {
    const result = await fetchUpstreamWithRedirects(url, {
      method: 'GET',
      headersBuilder: () => ({
        'User-Agent': userAgent,
        Accept: accept,
        'Accept-Encoding': 'gzip, deflate, br',
        ...(referer ? { Referer: referer } : {})
      }),
      timeout,
      signal,
      registerCleanup,
      onFinalResponse: upstream => readUpstreamTextBody(upstream, { signal, maxBytes })
    });
    succeeded = true;
    return result;
  } finally {
    cleanupSignal();
    if (!succeeded) {
      for (const fn of cleanups.splice(0)) {
        fn();
      }
    } else {
      cleanups.length = 0;
    }
  }
}
