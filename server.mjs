import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { isPrivateAddress } from './server-api/ssrf.mjs';
import {
  applyProxyCorsHeaders,
  buildProxyCorsHeaders,
  isAllowedLogoutOrigin,
  isJsonContentType,
  isValidProbeRange,
  parseCsvList,
  sanitizeUrlForLog,
  waitRetryBackoff
} from './server-api/http-utils.mjs';
import { createRateLimiter } from './server-api/rate-limit.mjs';
import {
  buildDecoderChain,
  fetchBinary as nodeFetchBinary,
  fetchText as nodeFetchText,
  fetchUpstreamWithRedirects,
  isAbortError,
  isAllowedTargetUrl,
  isSsrfError
} from './server-api/node-fetch.mjs';
import {
  DROPPED_PROXY_HEADERS,
  HTML_CSP,
  PROXY_CONTENT_SECURITY_POLICY,
  applyBaselineSecurityHeaders,
  buildProxyCacheControl,
  getTargetReferer,
  isActiveContentMediaType,
  isNullBodyStatus,
  isUpstreamAuthStatus,
  parseProxyTargetPath,
  stripTransformedValidators
} from './server-api/proxy-headers.mjs';
import {
  attachConnectRejector,
  createNodeApiV1Handler
} from './server-api/node-api-adapter.mjs';
import {
  isSecureProxyRequest,
  isTrustedProxyAddress as isTrustedProxyIp,
  isTrustedProxyRequest,
  normalizeIpAddress,
  parseTrustProxySetting
} from './server-api/node-net-utils.mjs';
import {
  M3U8_CONTENT_TYPE,
  M3U8_MAX_BYTES,
  M3U8_MAX_CACHE_TTL,
  M3U8_SNIFF_LIMIT,
  inspectM3u8Prefix,
  isM3u8ContentType,
  isM3u8Payload,
  rewriteM3u8Playlist,
  samplePrefixBytes,
  toProxyUrl
} from './server-api/hls-rewrite.mjs';
import {
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  resolvePasswordHash,
  createSessionToken,
  verifySessionToken,
  verifyPasswordInput,
  buildSetCookieHeader,
  buildClearCookieHeader,
  renderEnvInjection
} from './server-api/auth.mjs';
import {
  ALLOWED_ROOT_FILE_SET,
  ALLOWED_STATIC_DIR_SET,
  STEALTH_ROOT_FILE_SET,
  isSearchRoute,
  parseBooleanEnv,
  shouldEmitLogoutClearCookie,
  stealthErrorText,
  verifySessionFromCookieHeader
} from './server-api/runtime-policy.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_REALPATH = fs.realpathSync(__dirname);

// 零依赖最小 .env 加载器：忽略注释与空行，剥离成对引号，单遍反转义避免 \\n 误转义，绝不覆盖已有 process.env 键
function loadEnvFile(envPath) {
  let content;
  try {
    content = fs.readFileSync(envPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    console.warn('读取 .env 失败:', error?.message || 'Unknown error');
    return;
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const entry = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (Object.hasOwn(process.env, key)) continue;

    let value = entry.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\([\\nrt"])/g, (_, ch) => {
        switch (ch) {
          case '\\': return '\\';
          case 'n': return '\n';
          case 'r': return '\r';
          case 't': return '\t';
          case '"': return '"';
          default: return ch;
        }
      });
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadEnvFile(path.join(__dirname, '.env'));

function parseNonNegativeInt(raw, fallback) {
  const value = Number.parseInt(String(raw ?? ''), 10);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function parsePositiveInt(raw, fallback) {
  const value = Number.parseInt(String(raw ?? ''), 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function parseCookieSecureSetting(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value || value === 'auto') return 'auto';
  if (['1', 'true', 'yes', 'on'].includes(value)) return 'always';
  if (['0', 'false', 'no', 'off'].includes(value)) return 'never';
  return 'auto';
}

function parseCacheMaxAgeSeconds(raw, fallbackSeconds = 86400) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text) return fallbackSeconds;
  if (/^\d+$/.test(text)) {
    const secs = Number(text);
    return Number.isSafeInteger(secs) && secs >= 0 ? secs : fallbackSeconds;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w|y)$/.exec(text);
  if (!match) return fallbackSeconds;
  const amount = Number(match[1]);
  const unitSeconds = {
    ms: 0.001,
    s: 1,
    m: 60,
    h: 3600,
    d: 86400,
    w: 604800,
    y: 31557600
  }[match[2]];
  return Math.max(0, Math.floor(amount * unitSeconds));
}

const config = {
  host: process.env.HOST || '0.0.0.0',
  port: parseNonNegativeInt(process.env.PORT, 8080),
  password: process.env.PASSWORD || '',
  passwordHash: process.env.PASSWORD_HASH || '',
  sessionSecret: (process.env.SESSION_SECRET || '').trim(),
  corsOrigin: (process.env.CORS_ORIGIN || '').trim(),
  timeout: parsePositiveInt(process.env.REQUEST_TIMEOUT, 8000),
  proxyIdleTimeout: parsePositiveInt(process.env.PROXY_IDLE_TIMEOUT, 60_000),
  maxRetries: parseNonNegativeInt(process.env.MAX_RETRIES, 2),
  cacheMaxAge: process.env.CACHE_MAX_AGE || '1d',
  proxyRateLimit: parsePositiveInt(process.env.PROXY_RATE_LIMIT, 300),
  proxyMaxBytes: parsePositiveInt(process.env.PROXY_MAX_BYTES, 50 * 1024 * 1024),
  apiV1MaxConcurrent: parsePositiveInt(process.env.API_V1_MAX_CONCURRENT, 64),
  trustProxy: parseTrustProxySetting(process.env.TRUST_PROXY),
  cookieSecure: parseCookieSecureSetting(process.env.COOKIE_SECURE),
  stealthMode: parseBooleanEnv(process.env.STEALTH_MODE),
  filteredHeaders: parseCsvList(process.env.FILTERED_HEADERS, ''),
  userAgent: process.env.USER_AGENT || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  debug: process.env.DEBUG === 'true'
};

const EFFECTIVE_DROPPED_PROXY_HEADERS = new Set([
  ...DROPPED_PROXY_HEADERS,
  ...config.filteredHeaders
]);

const CACHE_MAX_AGE_SECONDS = parseCacheMaxAgeSeconds(config.cacheMaxAge, 86400);
const AUTH_BODY_LIMIT_BYTES = 4 * 1024;
const AUTH_BODY_TIMEOUT_MS = 5000;
const MAX_CONCURRENT_LOGINS_PER_IP = 2;
const PROBE_MAX_BYTES = 2 * 1024 * 1024;
const PROXY_RANGE_WINDOW_BYTES = 16 * 1024 * 1024;
const API_FETCH_MAX_BYTES = 12 * 1024 * 1024;
const RETRY_BACKOFF_MIN_MS = 150;
const RETRY_BACKOFF_MAX_MS = 300;
const STATIC_COMPRESS_MIN_BYTES = 1024;
const STATIC_COMPRESS_CACHE_MAX_FILE_BYTES = 2 * 1024 * 1024;
const STATIC_COMPRESS_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const STATIC_COMPRESS_CACHE_MAX_ENTRIES = 64;
const COMPRESSIBLE_STATIC_EXTS = new Set(['.js', '.mjs', '.css', '.html', '.json', '.map', '.svg', '.xml', '.txt']);
const STEALTH_ROOT_FILES = STEALTH_ROOT_FILE_SET;

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);
const proxyCorsHeaders = buildProxyCorsHeaders(config.corsOrigin);
const proxyPreflightCorsHeaders = buildProxyCorsHeaders(config.corsOrigin, { preflight: true });
const proxyNoStoreHeaders = Object.freeze(applyProxyCorsHeaders({ 'Cache-Control': 'no-store' }, proxyCorsHeaders));

function negotiateStaticEncoding(acceptEncodingHeader) {
  if (typeof acceptEncodingHeader !== 'string' || !acceptEncodingHeader.trim()) {
    return null;
  }
  let brQ = null;
  let gzipQ = null;
  let starQ = null;
  for (const rawPart of acceptEncodingHeader.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    const [rawCoding, ...params] = part.split(';');
    const coding = rawCoding.trim().toLowerCase();
    let q = 1;
    for (const param of params) {
      const [k, v] = param.split('=');
      if (k && k.trim().toLowerCase() === 'q') {
        const parsed = Number(v?.trim());
        q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
      }
    }
    if (coding === 'br') brQ = q;
    else if (coding === 'gzip' || coding === 'x-gzip') gzipQ = gzipQ === null ? q : Math.max(gzipQ, q);
    else if (coding === '*') starQ = q;
  }
  const effectiveBr = brQ !== null ? brQ : (starQ ?? 0);
  const effectiveGzip = gzipQ !== null ? gzipQ : (starQ ?? 0);
  if (effectiveBr <= 0 && effectiveGzip <= 0) return null;
  return effectiveBr >= effectiveGzip ? 'br' : 'gzip';
}

function compressBuffer(buffer, encoding) {
  if (encoding === 'br') {
    return brotliCompressAsync(buffer, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 }
    });
  }
  return gzipAsync(buffer, { level: 6 });
}

const staticCompressionCache = new Map();
let staticCompressionCacheBytes = 0;

function setStaticCompressionCache(key, buffer) {
  if (buffer.length > STATIC_COMPRESS_CACHE_MAX_BYTES) return;
  const existing = staticCompressionCache.get(key);
  if (existing) {
    staticCompressionCache.delete(key);
    staticCompressionCacheBytes = Math.max(0, staticCompressionCacheBytes - existing.length);
  }
  while (
    staticCompressionCache.size >= STATIC_COMPRESS_CACHE_MAX_ENTRIES ||
    (staticCompressionCache.size > 0 && staticCompressionCacheBytes + buffer.length > STATIC_COMPRESS_CACHE_MAX_BYTES)
  ) {
    const oldestKey = staticCompressionCache.keys().next().value;
    const oldestBuf = staticCompressionCache.get(oldestKey);
    staticCompressionCache.delete(oldestKey);
    staticCompressionCacheBytes = Math.max(0, staticCompressionCacheBytes - (oldestBuf?.length || 0));
  }
  staticCompressionCache.set(key, buffer);
  staticCompressionCacheBytes += buffer.length;
}

async function getCompressedStaticFile(realFile, stat, encoding) {
  const cacheKey = `${realFile}:${stat.size}:${Math.floor(stat.mtimeMs)}:${encoding}`;
  const hit = staticCompressionCache.get(cacheKey);
  if (hit) {
    staticCompressionCache.delete(cacheKey);
    staticCompressionCache.set(cacheKey, hit);
    return hit;
  }
  const rawBuffer = await fs.promises.readFile(realFile);
  const compressed = await compressBuffer(rawBuffer, encoding);
  setStaticCompressionCache(cacheKey, compressed);
  return compressed;
}

const canonicalHash = await resolvePasswordHash({
  password: config.password,
  passwordHash: config.passwordHash
});

function errorText(defaultMessage, neutralMessage) {
  return stealthErrorText(config.stealthMode, defaultMessage, neutralMessage);
}

const log = (...args) => {
  if (config.debug) {
    console.log('[DEBUG]', ...args);
  }
};

const loginFailureLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15
});

const proxyRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: config.proxyRateLimit
});

const inFlightLogins = new Map();

// 仅在显式开启 TRUST_PROXY（1/true/private/IP 或 CIDR 列表）或来自本机回环反代连接时信任转发头，避免公网直连伪造
function isTrustedProxyAddress(remoteAddress, setting = config.trustProxy) {
  return isTrustedProxyIp(remoteAddress, setting);
}

function isTrustedProxy(req) {
  return isTrustedProxyRequest(req, config.trustProxy);
}

function getClientIp(req) {
  if (isTrustedProxy(req)) {
    const xff = String(req.headers['x-forwarded-for'] || '').trim();
    if (xff) {
      const parts = xff.split(',').map(part => part.trim()).filter(Boolean);
      if (config.trustProxy.mode === 'list' || config.trustProxy.mode === 'loopback') {
        for (let i = parts.length - 1; i >= 0; i--) {
          const candidate = normalizeIpAddress(parts[i]);
          if (!candidate || !net.isIP(candidate)) {
            break;
          }
          if (!isTrustedProxyAddress(candidate)) {
            return candidate;
          }
        }
      } else if (config.trustProxy.mode === 'always') {
        const candidate = normalizeIpAddress(parts[parts.length - 1]);
        if (candidate && net.isIP(candidate)) {
          return candidate;
        }
      }
    }
  }
  const raw = normalizeIpAddress(req.socket?.remoteAddress || '');
  return raw || 'unknown';
}

function isSecureRequest(req) {
  return isSecureProxyRequest(req, config.trustProxy);
}

function isInternalUpstreamHost(rawHost) {
  if (!rawHost) return true;
  try {
    const parsed = new URL(`http://${rawHost}`);
    const hostname = normalizeIpAddress(parsed.hostname);
    if (!hostname) return true;
    if (hostname === 'localhost' || hostname === '::1') return true;
    if (net.isIPv4(hostname) && hostname.startsWith('127.')) return true;
    if (config.trustProxy.mode === 'list' && net.isIP(hostname) && isTrustedProxyAddress(hostname)) {
      return true;
    }
    if (config.trustProxy.mode === 'always' && net.isIP(hostname) && isPrivateAddress(hostname)) {
      return true;
    }
    if (
      (config.trustProxy.mode === 'always' || config.trustProxy.mode === 'list') &&
      !net.isIP(hostname) &&
      !/[.:]/.test(hostname)
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

function getExpectedRequestOrigin(req) {
  const rawHost = String(req.headers.host || '').trim();
  let host = rawHost;
  if (isTrustedProxy(req) && isInternalUpstreamHost(rawHost)) {
    const xfh = String(req.headers['x-forwarded-host'] || '').trim();
    if (xfh) {
      const parts = xfh.split(',').map(part => part.trim()).filter(Boolean);
      if (parts.length > 0) {
        host = parts[parts.length - 1];
      }
    }
  }
  if (!host) return '';
  const proto = isSecureRequest(req) ? 'https' : 'http';
  try {
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return '';
  }
}

function shouldSetSecureCookie(req) {
  if (config.cookieSecure === 'always') return true;
  if (config.cookieSecure === 'never') return false;
  return isSecureRequest(req);
}

async function hasValidSession(req) {
  const { authenticated } = await verifySessionFromCookieHeader(req.headers.cookie || '', {
    canonicalHash,
    sessionSecret: config.sessionSecret,
    cookieName: SESSION_COOKIE_NAME,
    verifyToken: verifySessionToken
  });
  return authenticated;
}

function applySecurityHeaders(req, res) {
  applyBaselineSecurityHeaders(res, {
    isHttps: isSecureRequest(req),
    frameOptions: 'SAMEORIGIN'
  });
}

function sendBody(req, res, statusCode, body, headers = {}) {
  if (res.writableEnded || res.destroyed) return;
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) res.setHeader(key, value);
  }
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
  if (!res.hasHeader('Content-Length')) {
    res.setHeader('Content-Length', String(buffer.length));
  }
  res.statusCode = statusCode;
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(buffer);
  }
}

function sendJson(req, res, statusCode, payload, headers = {}) {
  sendBody(req, res, statusCode, JSON.stringify(payload), {
    'Content-Type': 'application/json; charset=utf-8',
    ...headers
  });
}

function sendText(req, res, statusCode, text, headers = {}) {
  sendBody(req, res, statusCode, text, {
    'Content-Type': 'text/plain; charset=utf-8',
    ...headers
  });
}

function sendHtml(req, res, statusCode, html, headers = {}) {
  sendBody(req, res, statusCode, html, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': HTML_CSP,
    ...headers
  });
}

function sendNotFound(req, res, headers = {}) {
  sendText(req, res, 404, errorText('页面未找到', 'Not Found'), {
    'Cache-Control': 'no-store',
    ...headers
  });
}

function buildWeakEtag(size, mtimeMs, suffix = '') {
  const sizeHex = Math.max(0, Math.floor(Number(size) || 0)).toString(16);
  const mtimeHex = Math.max(0, Math.floor(Number(mtimeMs) || 0)).toString(16);
  return suffix ? `W/"${sizeHex}-${mtimeHex}-${suffix}"` : `W/"${sizeHex}-${mtimeHex}"`;
}

function isNotModified(req, etag, mtimeMs, { allowIfModifiedSince = true } = {}) {
  const ifNoneMatch = req.headers['if-none-match'];
  if (typeof ifNoneMatch === 'string' && ifNoneMatch.trim()) {
    const trimmed = ifNoneMatch.trim();
    if (trimmed === '*') return true;
    const stripWeak = tag => tag.trim().replace(/^W\//i, '');
    const target = stripWeak(etag);
    return trimmed.split(',').some(candidate => stripWeak(candidate) === target);
  }
  if (!allowIfModifiedSince) {
    return false;
  }
  const ifModifiedSince = req.headers['if-modified-since'];
  if (typeof ifModifiedSince === 'string' && ifModifiedSince.trim()) {
    const sinceMs = Date.parse(ifModifiedSince);
    if (Number.isFinite(sinceMs)) {
      const fileSecMs = Math.floor(mtimeMs / 1000) * 1000;
      return fileSecMs <= sinceMs;
    }
  }
  return false;
}

function renderPage(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  return renderEnvInjection(content, { passwordConfigured: Boolean(canonicalHash) });
}

// 启动时一次性预渲染入口 HTML，避免每次请求重复读盘与正则替换；与 CF _middleware.js 对齐发 no-store 且不下发 Last-Modified/ETag
const PRE_RENDERED_PAGES = new Map();
for (const pageName of ['index.html', 'player.html', 'diagnostics.html']) {
  const filePath = path.join(__dirname, pageName);
  try {
    const buffer = Buffer.from(renderPage(filePath), 'utf8');
    PRE_RENDERED_PAGES.set(pageName, {
      buffer,
      compressed: Object.create(null)
    });
  } catch (error) {
    console.warn(`预渲染页面失败 (${pageName}):`, error?.message || 'Unknown error');
  }
}

function createHttpError(status, message) {
  const err = new Error(message);
  err.httpStatus = status;
  return err;
}

function readJsonBody(req, limitBytes = AUTH_BODY_LIMIT_BYTES, timeoutMs = AUTH_BODY_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const rawLength = req.headers['content-length'];
    if (rawLength !== undefined) {
      const parsedLength = Number(rawLength);
      if (Number.isFinite(parsedLength) && parsedLength > limitBytes) {
        return reject(createHttpError(413, '请求体过大'));
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
    };

    const fail = err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      req.pause();
      fail(createHttpError(408, '请求超时'));
    }, timeoutMs);
    timer.unref?.();

    const onData = chunk => {
      totalBytes += chunk.length;
      if (totalBytes > limitBytes) {
        req.pause();
        fail(createHttpError(413, '请求体过大'));
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const rawText = Buffer.concat(chunks).toString('utf8').trim();
      if (!rawText) {
        return reject(createHttpError(400, '无效的请求体'));
      }
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return reject(createHttpError(400, '无效的请求体'));
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return reject(createHttpError(400, '无效的请求体'));
      }
      resolve(parsed);
    };

    const onError = () => fail(createHttpError(400, '无效的请求体'));
    const onAborted = () => fail(createHttpError(400, '请求已中断'));

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function parseDeclaredContentLength(rawHeader) {
  const value = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function proxyResponseHeaders(upstreamHeaders, {
  statusCode = 200,
  isCompressed = false,
  probe = false,
  range = false,
  isM3u8 = false,
  finalUrl = '',
  maxBytes = config.proxyMaxBytes
} = {}) {
  const headers = {};
  for (const [key, value] of Object.entries(upstreamHeaders || {})) {
    const lowerKey = key.toLowerCase();
    if (EFFECTIVE_DROPPED_PROXY_HEADERS.has(lowerKey) || value === undefined) continue;
    headers[lowerKey] = value;
  }

  const rawContentType = String(headers['content-type'] || '');
  if (isM3u8) {
    headers['content-type'] = M3U8_CONTENT_TYPE;
  } else if (isActiveContentMediaType(rawContentType)) {
    headers['content-type'] = 'text/plain; charset=utf-8';
  }

  // 响应体经过解压、M3U8 改写或 ?probe=1 截断后，原强验证器与字节范围声明已失效（RFC 9110 §8.8.3）
  if (isCompressed || isM3u8 || probe) {
    stripTransformedValidators(headers);
  }

  const declaredLength = parseDeclaredContentLength(upstreamHeaders?.['content-length']);
  if (
    !isM3u8 &&
    !isCompressed &&
    declaredLength !== null &&
    declaredLength <= maxBytes &&
    (statusCode === 200 || statusCode === 206)
  ) {
    headers['content-length'] = String(declaredLength);
  }

  const m3u8CacheTtl = Math.min(CACHE_MAX_AGE_SECONDS, M3U8_MAX_CACHE_TTL);
  const m3u8Fallback = m3u8CacheTtl > 0 ? `private, max-age=${m3u8CacheTtl}` : 'private, no-cache';
  headers['cache-control'] = buildProxyCacheControl(upstreamHeaders?.['cache-control'], {
    statusCode,
    contentType: isM3u8 ? M3U8_CONTENT_TYPE : rawContentType,
    probe,
    range,
    finalUrl,
    fallback: isM3u8 ? m3u8Fallback : 'private, no-cache',
    maxAgeCap: isM3u8 ? m3u8CacheTtl : null
  });
  headers['content-security-policy'] = PROXY_CONTENT_SECURITY_POLICY;
  return applyProxyCorsHeaders(headers, proxyCorsHeaders);
}

function shouldRetryProxyError(error, statusCode, signal) {
  if (signal?.aborted) return false;
  if (isAbortError(error, signal)) return false;
  if (isSsrfError(error)) return false;
  if (Number.isInteger(statusCode) && statusCode > 0) {
    return statusCode >= 500 && statusCode < 600;
  }
  return true;
}

function streamUpstreamResponse(upstream, { req, res, controller, probe, range = '', isDisconnected, registerCleanup }) {
  const { response: upstreamRes, destroyTransport, releaseTransport, statusCode, finalUrl } = upstream;
  const maxBytes = probe ? Math.min(config.proxyMaxBytes, PROBE_MAX_BYTES) : config.proxyMaxBytes;
  const isRangeRequest = Boolean(range);

  let finished = false;
  let completedNormally = false;
  let upstreamEnded = false;
  let headersWritten = false;
  let exceeded = false;
  let streamedBytes = 0;
  let pausedForBackpressure = false;
  let idleTimer = null;
  let drainTimer = null;
  let decoders = [];
  let onDrain = null;
  let mode = 'passthrough';
  let bufferedChunks = null;
  let bufferedBytes = 0;

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const clearDrainTimer = () => {
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
  };

  const swallowUpstreamError = () => {};

  const finishNormal = () => {
    if (completedNormally) return;
    completedNormally = true;
    clearIdleTimer();
    clearDrainTimer();
    bufferedChunks = null;
    bufferedBytes = 0;
    if (onDrain) res.removeListener('drain', onDrain);
    if (typeof releaseTransport === 'function') {
      releaseTransport();
    }
  };

  const destroyAll = () => {
    if (completedNormally) return;
    clearIdleTimer();
    clearDrainTimer();
    bufferedChunks = null;
    bufferedBytes = 0;
    if (onDrain) res.removeListener('drain', onDrain);
    for (const decoder of decoders) {
      if (!decoder.destroyed) decoder.destroy();
    }
    if (upstreamRes.listenerCount('error') === 0) {
      upstreamRes.on('error', swallowUpstreamError);
    }
    if (!upstreamRes.destroyed) upstreamRes.destroy();
    destroyTransport();
  };

  upstreamRes.once?.('end', () => { upstreamEnded = true; });
  registerCleanup(destroyAll);

  if (isDisconnected() || controller.signal.aborted) {
    finished = true;
    destroyAll();
    return;
  }

  // 绝不向浏览器透传第三方上游 401/407，避免触发前端全站登出
  if (isUpstreamAuthStatus(statusCode)) {
    finished = true;
    controller.abort();
    destroyAll();
    if (!res.headersSent) {
      sendText(req, res, 502, errorText('上游资源鉴权失败', 'Bad Gateway'), proxyNoStoreHeaders);
    } else if (!res.destroyed) {
      res.destroy();
    }
    return;
  }

  // 在同步阶段立即检查上游流是否已中止或销毁，防止漏掉早于绑定触发的事件
  if (upstreamRes.aborted || (upstreamRes.destroyed && !upstreamRes.complete) || upstreamRes.errored) {
    finished = true;
    controller.abort();
    destroyAll();
    if (!res.headersSent) {
      sendText(req, res, 502, errorText('上游响应流中断', 'Bad Gateway'), proxyNoStoreHeaders);
    } else if (!res.destroyed) {
      res.destroy();
    }
    return;
  }

  const isHead = req.method === 'HEAD';
  const isEmptyBody = isHead || isNullBodyStatus(statusCode);
  const encodingHeader = upstreamRes.headers?.['content-encoding'];
  // 先仅校验 Content-Encoding 与声明长度，避免 502/413 拒绝路径无效创建 zlib 解码流并 pipe 上游响应
  const encodingCheck = buildDecoderChain(null, encodingHeader);
  const isCompressed = encodingCheck.codings.length > 0;

  if (!isEmptyBody && encodingCheck.unsupported) {
    finished = true;
    controller.abort();
    destroyAll();
    if (!res.headersSent) {
      sendText(req, res, 502, errorText('不支持的内容编码', 'Bad Gateway'), proxyNoStoreHeaders);
    } else if (!res.destroyed) {
      res.destroy();
    }
    return;
  }

  const declaredLength = parseDeclaredContentLength(upstreamRes.headers?.['content-length']);
  // 测速探针 (?probe=1) 遇到忽略 Range 且返回 >2 MiB 的上游时，与 CF 版保持一致：流式截断于 2 MiB 而非直接 413
  // HEAD 与空体状态码（204/205/304）无消息体，跳过 declaredLength 上限与解码管道
  if (!probe && !isEmptyBody && declaredLength !== null && declaredLength > maxBytes) {
    finished = true;
    controller.abort();
    destroyAll();
    if (!res.headersSent) {
      sendText(req, res, 413, errorText('响应内容超过大小限制', 'Payload Too Large'), proxyNoStoreHeaders);
    } else if (!res.destroyed) {
      res.destroy();
    }
    return;
  }

  const upstreamContentType = String(upstreamRes.headers?.['content-type'] || '');
  const declaredM3u8ContentType = isM3u8ContentType(upstreamContentType);
  const m3u8MaxBytes = Math.min(maxBytes, M3U8_MAX_BYTES);
  const canRewriteM3u8 =
    !isEmptyBody &&
    !isRangeRequest &&
    !probe &&
    statusCode === 200;

  // 对齐 CF 代理：显式声明 M3U8 且未压缩体积已超 2 MiB 时直接返回 413，不再透传未改写原文
  if (canRewriteM3u8 && declaredM3u8ContentType && !isCompressed && declaredLength !== null && declaredLength > m3u8MaxBytes) {
    finished = true;
    exceeded = true;
    controller.abort();
    destroyAll();
    if (!res.headersSent) {
      sendText(req, res, 413, errorText('响应内容超过大小限制', 'Payload Too Large'), proxyNoStoreHeaders);
    } else if (!res.destroyed) {
      res.destroy();
    }
    return;
  }

  const chain = isEmptyBody ? encodingCheck : buildDecoderChain(upstreamRes, encodingHeader);
  const { stream: activeStream } = chain;
  decoders = chain.decoders;

  if (canRewriteM3u8) {
    mode = 'sniff';
    bufferedChunks = [];
    bufferedBytes = 0;
  }

  const headers = proxyResponseHeaders(upstreamRes.headers, {
    statusCode,
    isCompressed,
    probe,
    range: isRangeRequest,
    finalUrl,
    maxBytes
  });

  const writeResponseHeaders = (customHeaders = headers) => {
    if (headersWritten || res.headersSent) return;
    headersWritten = true;
    for (const [key, value] of Object.entries(customHeaders)) {
      res.setHeader(key, value);
    }
    // 写入上游净化后的响应头后再重申本站安全头，杜绝上游覆写 HSTS/Referrer/Permissions/XFO
    applySecurityHeaders(req, res);
    res.writeHead(statusCode || 500);
  };

  const writeChunksToResponse = chunksToWrite => {
    writeResponseHeaders();
    let needDrain = false;
    for (const buf of chunksToWrite) {
      if (finished || isDisconnected()) break;
      if (buf.length > 0 && !res.write(buf)) {
        needDrain = true;
      }
    }
    if (finished || isDisconnected()) return;
    if (needDrain) {
      const wasPaused = pausedForBackpressure;
      pausedForBackpressure = true;
      clearIdleTimer();
      activeStream.pause();
      if (!wasPaused) {
        armDrainTimer();
        res.once('drain', onDrain);
      }
    } else if (!pausedForBackpressure) {
      armIdleTimer();
    }
  };

  const flushAndSwitchToPassthrough = () => {
    mode = 'passthrough';
    const pending = bufferedChunks || [];
    bufferedChunks = null;
    bufferedBytes = 0;
    writeChunksToResponse(pending);
  };

  const handleExceed = () => {
    if (finished) return;
    finished = true;
    exceeded = true;
    controller.abort();
    destroyAll();
    // 首包即超限时尚未写头，确保完整返回 413 且后续上游 error 事件不会中途销毁连接
    if (!res.headersSent) {
      sendText(req, res, 413, errorText('响应内容超过大小限制', 'Payload Too Large'), proxyNoStoreHeaders);
    } else if (!res.destroyed) {
      res.destroy();
    }
  };

  const handleInvalidM3u8 = () => {
    if (finished || exceeded) return;
    finished = true;
    controller.abort();
    destroyAll();
    if (isDisconnected()) return;
    if (!res.headersSent) {
      sendText(req, res, 502, errorText('上游响应不是有效的 M3U8 播放列表', 'Bad Gateway'), proxyNoStoreHeaders);
    } else if (!res.destroyed) {
      res.destroy();
    }
  };

  const handleStreamError = () => {
    if (finished || exceeded) return;
    finished = true;
    controller.abort();
    destroyAll();
    if (isDisconnected()) return;
    if (!res.headersSent) {
      sendText(req, res, 502, errorText('上游响应流中断', 'Bad Gateway'), proxyNoStoreHeaders);
    } else if (!res.destroyed) {
      res.destroy();
    }
  };

  const handleBackpressureTimeout = () => {
    if (finished || exceeded) return;
    finished = true;
    controller.abort();
    destroyAll();
    if (!res.destroyed) {
      res.destroy();
    }
  };

  const armIdleTimer = () => {
    clearIdleTimer();
    if (finished || exceeded || pausedForBackpressure || isDisconnected() || controller.signal.aborted) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (finished || exceeded || pausedForBackpressure) return;
      handleStreamError();
    }, config.proxyIdleTimeout);
    idleTimer.unref?.();
  };

  const armDrainTimer = () => {
    clearDrainTimer();
    if (finished || exceeded || !pausedForBackpressure || isDisconnected() || controller.signal.aborted) {
      return;
    }
    drainTimer = setTimeout(() => {
      drainTimer = null;
      if (finished || exceeded || !pausedForBackpressure) return;
      handleBackpressureTimeout();
    }, config.proxyIdleTimeout);
    drainTimer.unref?.();
  };

  upstreamRes.on('error', handleStreamError);
  upstreamRes.on('aborted', handleStreamError);
  for (const decoder of decoders) {
    decoder.on('error', handleStreamError);
  }
  if (activeStream && activeStream !== upstreamRes) {
    activeStream.on('error', handleStreamError);
  }

  res.on('error', () => {
    if (finished) return;
    finished = true;
    controller.abort();
    destroyAll();
  });

  if (isEmptyBody) {
    finished = true;
    writeResponseHeaders();
    res.end();
    if (upstreamEnded || upstreamRes.readableEnded) {
      finishNormal();
    } else {
      upstreamRes.once('end', finishNormal);
      upstreamRes.once('error', destroyAll);
      upstreamRes.once('aborted', destroyAll);
      upstreamRes.once('close', destroyAll);
      upstreamRes.resume();
    }
    return;
  }

  onDrain = () => {
    clearDrainTimer();
    pausedForBackpressure = false;
    if (!finished && !exceeded && !isDisconnected() && !controller.signal.aborted) {
      armIdleTimer();
      activeStream.resume();
    }
  };

  if (activeStream !== upstreamRes) {
    upstreamRes.on('data', () => {
      if (!pausedForBackpressure) {
        armIdleTimer();
      }
    });
  }

  armIdleTimer();

  activeStream.on('data', chunk => {
    if (finished || isDisconnected() || controller.signal.aborted) {
      destroyAll();
      return;
    }
    if (probe) {
      const remaining = maxBytes - streamedBytes;
      if (remaining <= 0) {
        finished = true;
        writeResponseHeaders();
        res.end();
        controller.abort();
        destroyAll();
        return;
      }
      if (chunk.length >= remaining) {
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        streamedBytes += slice.length;
        finished = true;
        writeResponseHeaders();
        if (slice.length > 0) res.write(slice);
        res.end();
        controller.abort();
        destroyAll();
        return;
      }
    }
    streamedBytes += chunk.length;
    if (streamedBytes > maxBytes) {
      handleExceed();
      return;
    }
    if (mode === 'sniff') {
      bufferedChunks.push(chunk);
      bufferedBytes += chunk.length;
      const verdict = inspectM3u8Prefix(samplePrefixBytes(bufferedChunks, M3U8_SNIFF_LIMIT));
      if (verdict === 'yes') {
        mode = 'buffer_m3u8';
        if (bufferedBytes > m3u8MaxBytes || (!isCompressed && declaredLength !== null && declaredLength > m3u8MaxBytes)) {
          handleExceed();
        } else {
          armIdleTimer();
        }
        return;
      }
      if (verdict === 'no' || bufferedBytes >= M3U8_SNIFF_LIMIT) {
        if (declaredM3u8ContentType) {
          handleInvalidM3u8();
        } else {
          flushAndSwitchToPassthrough();
        }
        return;
      }
      armIdleTimer();
      return;
    }
    if (mode === 'buffer_m3u8') {
      bufferedChunks.push(chunk);
      bufferedBytes += chunk.length;
      if (bufferedBytes > m3u8MaxBytes) {
        handleExceed();
        return;
      }
      armIdleTimer();
      return;
    }
    writeChunksToResponse([chunk]);
  });

  activeStream.on('end', () => {
    if (finished || exceeded || isDisconnected()) {
      destroyAll();
      return;
    }
    finished = true;
    const completeUpstream = () => {
      if (activeStream === upstreamRes || upstreamEnded || upstreamRes.readableEnded) {
        finishNormal();
      } else {
        destroyAll();
      }
    };
    if (mode === 'sniff' || mode === 'buffer_m3u8') {
      const pending = bufferedChunks || [];
      const totalBytes = bufferedBytes;
      bufferedChunks = null;
      bufferedBytes = 0;
      const rawBuffer = pending.length === 1
        ? pending[0]
        : (pending.length > 1 ? Buffer.concat(pending, totalBytes) : Buffer.alloc(0));

      if (rawBuffer.length > 0) {
        const rawText = rawBuffer.toString('utf8');
        if (isM3u8Payload(rawText)) {
          const rewrittenText = rewriteM3u8Playlist(rawText, finalUrl, {
            rewriteUrl: toProxyUrl,
            onInvalidUrl: 'drop',
            preserveEmptyLines: false,
            preserveDataUriAttributes: true
          });
          const rewrittenBuffer = Buffer.from(rewrittenText, 'utf8');
          const m3u8Headers = proxyResponseHeaders(upstreamRes.headers, {
            statusCode: 200,
            isCompressed: true,
            probe: false,
            range: false,
            isM3u8: true,
            finalUrl,
            maxBytes
          });
          delete m3u8Headers['content-encoding'];
          m3u8Headers['content-type'] = M3U8_CONTENT_TYPE;
          m3u8Headers['content-length'] = String(rewrittenBuffer.length);
          writeResponseHeaders(m3u8Headers);
          res.end(rewrittenBuffer);
          completeUpstream();
          return;
        }
      }
      if (declaredM3u8ContentType) {
        if (!res.headersSent) {
          sendText(req, res, 502, errorText('上游响应不是有效的 M3U8 播放列表', 'Bad Gateway'), proxyNoStoreHeaders);
        } else if (!res.destroyed) {
          res.destroy();
        }
        destroyAll();
        return;
      }
      writeResponseHeaders();
      if (rawBuffer.length > 0) {
        res.end(rawBuffer);
      } else {
        res.end();
      }
      completeUpstream();
      return;
    }
    writeResponseHeaders();
    res.end();
    completeUpstream();
  });
}

// 点播 API 取资源站数据用：复用统一 node-fetch 传输（SSRF 防护、代理、重定向与 12 MiB 解压上限）
function fetchText(url, options = {}) {
  return nodeFetchText(url, {
    ...options,
    timeout: parsePositiveInt(options.timeout, config.timeout),
    userAgent: config.userAgent,
    maxBytes: API_FETCH_MAX_BYTES
  });
}

function fetchBinary(url, options = {}) {
  return nodeFetchBinary(url, {
    ...options,
    userAgent: config.userAgent
  });
}

// 严格静态资源白名单：仅允许显式公开的目录与根文件，拒绝路径穿越、点文件、尾随斜杠及服务端源码/配置。
const ALLOWED_STATIC_DIRS = ALLOWED_STATIC_DIR_SET;
const LONG_CACHE_DIRS = new Set(['libs', 'image']);
const ALLOWED_ROOT_FILES = ALLOWED_ROOT_FILE_SET;

const MIME_TYPES = {
  '.apk': 'application/vnd.android.package-archive',
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.xml': 'application/xml; charset=utf-8'
};

function getContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

const STATIC_DIR_REALPATHS = new Map();
for (const dir of ALLOWED_STATIC_DIRS) {
  const fullDir = path.join(__dirname, dir);
  if (fs.existsSync(fullDir)) {
    STATIC_DIR_REALPATHS.set(dir, fs.realpathSync(fullDir));
  }
}

async function resolveAllowlistedFile(candidate, validateRealPath) {
  let realFile;
  try {
    realFile = await fs.promises.realpath(candidate);
  } catch {
    return null;
  }
  if (!validateRealPath(realFile)) {
    return null;
  }
  let stat;
  try {
    stat = await fs.promises.stat(realFile);
  } catch {
    return null;
  }
  if (!stat.isFile()) {
    return null;
  }
  return { realFile, stat };
}

function parseSingleByteRange(rawRangeHeader, totalSize) {
  if (typeof rawRangeHeader !== 'string') return null;
  const trimmed = rawRangeHeader.trim();
  if (!trimmed) return null;
  const unitMatch = /^bytes\s*=\s*(.+)$/i.exec(trimmed);
  if (!unitMatch) return null;
  const spec = unitMatch[1].trim();
  // 仅支持单段 bytes Range；多段（含逗号）按 RFC 9110 回退 200 整包返回
  if (!spec || spec.includes(',')) return null;
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (!match[1] && !match[2])) return null;

  const size = Math.max(0, Number(totalSize) || 0);
  if (size === 0) {
    return { unsatisfiable: true };
  }

  let start;
  let end;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { unsatisfiable: true };
    }
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    if (!Number.isSafeInteger(start) || start < 0 || start >= size) {
      return { unsatisfiable: true };
    }
    if (match[2] === '') {
      end = size - 1;
    } else {
      end = Number(match[2]);
      if (!Number.isSafeInteger(end) || end < start) {
        return { unsatisfiable: true };
      }
      end = Math.min(end, size - 1);
    }
  }
  return { unsatisfiable: false, start, end };
}

function matchesStaticIfRange(rawIfRange, etag, mtimeMs) {
  if (typeof rawIfRange !== 'string') return true;
  const trimmed = rawIfRange.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('"') || /^W\//i.test(trimmed)) {
    return trimmed === etag;
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return false;
  return Math.floor(mtimeMs / 1000) * 1000 === parsedMs;
}

function clearStaticRepresentationHeaders(res) {
  for (const name of [
    'Content-Encoding',
    'ETag',
    'Last-Modified',
    'Vary',
    'Accept-Ranges',
    'Content-Range',
    'Content-Length',
    'Content-Security-Policy'
  ]) {
    res.removeHeader(name);
  }
}

async function serveStaticFile(req, res, realFile, cacheControl, preloadedStat = null) {
  if (res.writableEnded || res.destroyed) return;
  let stat = preloadedStat;
  if (!stat) {
    try {
      stat = await fs.promises.stat(realFile);
      if (!stat.isFile()) {
        sendNotFound(req, res);
        return;
      }
    } catch {
      sendNotFound(req, res);
      return;
    }
  }

  const ext = path.extname(realFile).toLowerCase();
  const isHtml = ext === '.html';
  const compressible = COMPRESSIBLE_STATIC_EXTS.has(ext) && stat.size >= STATIC_COMPRESS_MIN_BYTES;
  const encoding = compressible ? negotiateStaticEncoding(req.headers['accept-encoding']) : null;
  const etag = buildWeakEtag(stat.size, stat.mtimeMs, encoding || '');
  const lastModified = stat.mtime.toUTCString();

  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', lastModified);
  if (compressible) {
    res.setHeader('Vary', 'Accept-Encoding');
  }
  if (isHtml) {
    res.setHeader('Content-Security-Policy', HTML_CSP);
  }

  if (!cacheControl.includes('no-store') && isNotModified(req, etag, stat.mtimeMs, { allowIfModifiedSince: !encoding })) {
    res.statusCode = 304;
    res.end();
    return;
  }

  res.setHeader('Content-Type', getContentType(realFile));

  if (encoding) {
    if (stat.size <= STATIC_COMPRESS_CACHE_MAX_FILE_BYTES) {
      let compressed;
      try {
        compressed = await getCompressedStaticFile(realFile, stat, encoding);
      } catch {
        if (!res.headersSent) {
          clearStaticRepresentationHeaders(res);
          sendNotFound(req, res);
        } else if (!res.destroyed) {
          res.destroy();
        }
        return;
      }
      if (res.writableEnded || res.destroyed) return;
      res.setHeader('Content-Encoding', encoding);
      res.setHeader('Content-Length', String(compressed.length));
      res.statusCode = 200;
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(compressed);
      }
      return;
    }

    if (req.method === 'HEAD') {
      res.setHeader('Content-Encoding', encoding);
      res.statusCode = 200;
      res.end();
      return;
    }
    const stream = fs.createReadStream(realFile);
    let compressor = null;
    const destroyStreams = () => {
      if (!stream.destroyed) stream.destroy();
      if (compressor) {
        compressor.unpipe(res);
        if (!compressor.destroyed) compressor.destroy();
      }
    };
    res.on('close', destroyStreams);
    const onStreamError = () => {
      destroyStreams();
      if (!res.headersSent) {
        clearStaticRepresentationHeaders(res);
        sendNotFound(req, res);
      } else if (!res.destroyed) {
        res.destroy();
      }
    };
    stream.on('error', onStreamError);
    stream.once('open', () => {
      if (res.writableEnded || res.destroyed) {
        destroyStreams();
        return;
      }
      res.setHeader('Content-Encoding', encoding);
      res.statusCode = 200;
      compressor = encoding === 'br'
        ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
        : zlib.createGzip({ level: 6 });
      compressor.on('error', onStreamError);
      stream.pipe(compressor).pipe(res);
    });
    return;
  }

  res.setHeader('Accept-Ranges', 'bytes');

  const rawRangeHeader = typeof req.headers.range === 'string' ? req.headers.range : '';
  const parsedRange = rawRangeHeader && matchesStaticIfRange(req.headers['if-range'], etag, stat.mtimeMs)
    ? parseSingleByteRange(rawRangeHeader, stat.size)
    : null;

  if (parsedRange?.unsatisfiable) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Range', `bytes */${stat.size}`);
    res.setHeader('Content-Length', '0');
    res.statusCode = 416;
    res.end();
    return;
  }

  let streamOptions;
  if (parsedRange) {
    const { start, end } = parsedRange;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.setHeader('Content-Length', String(end - start + 1));
    res.statusCode = 206;
    streamOptions = { start, end };
  } else {
    res.setHeader('Content-Length', String(stat.size));
    res.statusCode = 200;
  }

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = streamOptions ? fs.createReadStream(realFile, streamOptions) : fs.createReadStream(realFile);
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.on('error', () => {
    stream.unpipe(res);
    if (!stream.destroyed) stream.destroy();
    if (!res.headersSent) {
      clearStaticRepresentationHeaders(res);
      sendNotFound(req, res);
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
  stream.pipe(res);
}

async function tryServeAllowlistedStatic(req, res, rawPathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(rawPathname);
  } catch {
    sendNotFound(req, res);
    return true;
  }

  if (!decodedPath || decodedPath.includes('\0') || decodedPath.includes('\\')) {
    sendNotFound(req, res);
    return true;
  }

  // 拒绝尾随斜杠文件路径（如 /js/config.js/）与重复斜杠
  if (decodedPath.endsWith('/') || decodedPath.includes('//')) {
    sendNotFound(req, res);
    return true;
  }

  const segments = decodedPath.split('/').filter(Boolean);
  if (segments.length === 0) return false;

  // 拒绝任何点文件或相对路径段（. / .. / .git / .env 等）
  if (segments.some(seg => seg.startsWith('.'))) {
    sendNotFound(req, res);
    return true;
  }

  // 显式允许的根目录文件
  if (segments.length === 1 && decodedPath === `/${segments[0]}` && ALLOWED_ROOT_FILES.has(segments[0])) {
    const stealthProtected = config.stealthMode && STEALTH_ROOT_FILES.has(segments[0]);
    if (stealthProtected && !(await hasValidSession(req))) {
      sendNotFound(req, res, { 'Cache-Control': 'no-store' });
      return true;
    }

    const candidate = path.resolve(__dirname, segments[0]);
    if (path.dirname(candidate) !== __dirname) {
      sendNotFound(req, res);
      return true;
    }
    const resolved = await resolveAllowlistedFile(
      candidate,
      realFile => path.dirname(realFile) === ROOT_REALPATH && ALLOWED_ROOT_FILES.has(path.basename(realFile))
    );
    if (!resolved) {
      sendNotFound(req, res);
      return true;
    }
    await serveStaticFile(req, res, resolved.realFile, stealthProtected ? 'private, no-store' : 'no-cache', resolved.stat);
    return true;
  }

  // 显式允许的静态子目录
  const topDir = segments[0];
  if (segments.length >= 2 && ALLOWED_STATIC_DIRS.has(topDir)) {
    const stealthProtected = config.stealthMode && topDir === 'download';
    if (stealthProtected && !(await hasValidSession(req))) {
      sendNotFound(req, res, { 'Cache-Control': 'no-store' });
      return true;
    }

    const realBase = STATIC_DIR_REALPATHS.get(topDir);
    if (!realBase) {
      sendNotFound(req, res);
      return true;
    }
    const subPath = segments.slice(1).join('/');
    const candidate = path.resolve(realBase, subPath);
    if (!candidate.startsWith(realBase + path.sep)) {
      sendNotFound(req, res);
      return true;
    }
    const resolved = await resolveAllowlistedFile(candidate, realFile => {
      if (!realFile.startsWith(realBase + path.sep)) return false;
      const safeRelPath = path.relative(realBase, realFile).split(path.sep).join('/');
      return Boolean(safeRelPath) && !safeRelPath.startsWith('..') && !safeRelPath.split('/').some(seg => seg.startsWith('.'));
    });
    if (!resolved) {
      sendNotFound(req, res);
      return true;
    }

    const cacheControl = stealthProtected
      ? 'private, no-store'
      : (LONG_CACHE_DIRS.has(topDir) ? `public, max-age=${CACHE_MAX_AGE_SECONDS}` : 'no-cache');
    await serveStaticFile(req, res, resolved.realFile, cacheControl, resolved.stat);
    return true;
  }

  return false;
}

function clampProxyRangeHeader(rawRange, maxBytes = config.proxyMaxBytes) {
  const trimmed = String(rawRange || '').trim();
  if (!trimmed) return '';
  const windowBytes = Math.max(1, Math.min(PROXY_RANGE_WINDOW_BYTES, maxBytes));

  const openMatch = /^bytes=(\d+)-$/i.exec(trimmed);
  if (openMatch) {
    const start = Number(openMatch[1]);
    if (Number.isSafeInteger(start) && start >= 0 && start <= Number.MAX_SAFE_INTEGER - windowBytes) {
      return `bytes=${start}-${start + windowBytes - 1}`;
    }
    return trimmed;
  }

  const closedMatch = /^bytes=(\d+)-(\d+)$/i.exec(trimmed);
  if (closedMatch) {
    const start = Number(closedMatch[1]);
    const end = Number(closedMatch[2]);
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start) {
      if ((end - start) >= windowBytes && start <= Number.MAX_SAFE_INTEGER - windowBytes) {
        return `bytes=${start}-${start + windowBytes - 1}`;
      }
    }
  }
  return trimmed;
}

async function handleProxyRoute(req, res, rawPathname, searchParams) {
  if (config.stealthMode && !config.corsOrigin && req.method !== 'GET' && req.method !== 'HEAD') {
    if (!(await hasValidSession(req))) {
      sendNotFound(req, res, { 'Cache-Control': 'no-store' });
      return;
    }
  }

  if (req.method === 'OPTIONS') {
    res.setHeader('Cache-Control', 'no-store');
    applyProxyCorsHeaders(res, proxyPreflightCorsHeaders);
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(
      req,
      res,
      405,
      errorText('不支持的请求方法', 'Method Not Allowed'),
      applyProxyCorsHeaders({ Allow: 'GET, HEAD, OPTIONS', 'Cache-Control': 'no-store' }, proxyCorsHeaders)
    );
    return;
  }

  const controller = new AbortController();
  const cleanups = [];
  let clientDisconnected = false;

  const registerCleanup = fn => {
    if (clientDisconnected) {
      fn();
    } else {
      cleanups.push(fn);
    }
  };

  const abortUpstream = () => {
    if (clientDisconnected) return;
    clientDisconnected = true;
    controller.abort();
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  };

  const onResClose = () => {
    req.removeListener('aborted', abortUpstream);
    res.removeListener('close', onResClose);
    if (!res.writableEnded) {
      abortUpstream();
    }
  };

  req.on('aborted', abortUpstream);
  res.on('close', onResClose);

  try {
    // 严格校验 HttpOnly 会话 Cookie（移除 ?auth= 查询参数鉴权）
    if (!(await hasValidSession(req))) {
      sendJson(req, res, 401, {
        success: false,
        error: errorText('代理访问未授权：请先登录', 'Unauthorized')
      }, proxyNoStoreHeaders);
      return;
    }

    // 单 IP 代理频率限制
    const clientIp = getClientIp(req);
    const rateState = proxyRateLimiter.consume(clientIp);
    if (rateState.blocked) {
      sendJson(req, res, 429, {
        success: false,
        error: errorText('代理请求过于频繁，请稍后再试', 'Too Many Requests')
      }, applyProxyCorsHeaders({
        'Cache-Control': 'no-store',
        'Retry-After': String(rateState.retryAfter)
      }, proxyCorsHeaders));
      return;
    }

    const parsedTarget = parseProxyTargetPath(rawPathname);
    if (!parsedTarget.ok) {
      if (parsedTarget.reason === 'not_found') {
        sendNotFound(req, res, proxyNoStoreHeaders);
      } else {
        sendText(req, res, 400, errorText('无效的 URL', 'Bad Request'), proxyNoStoreHeaders);
      }
      return;
    }
    const targetUrl = parsedTarget.rawUrl;

    const probe = searchParams.get('probe') === '1';
    const rawRange = String(req.headers.range || '');
    // 测速只读开头至多 2 MiB，与 Cloudflare 版代理一致
    if (probe && !isValidProbeRange(rawRange, PROBE_MAX_BYTES)) {
      sendText(req, res, 400, errorText('无效的测速范围', 'Bad Request'), proxyNoStoreHeaders);
      return;
    }
    // 非 probe 的开放区间/超大单段 Range 改写为有界分片窗口，避免 >50 MiB MP4 触发 413 断流
    const range = probe ? rawRange : clampProxyRangeHeader(rawRange, config.proxyMaxBytes);

    if (!isAllowedTargetUrl(targetUrl)) {
      sendText(req, res, 400, errorText('无效的 URL', 'Bad Request'), proxyNoStoreHeaders);
      return;
    }

    const sanitizedTargetUrl = parsedTarget.targetUrl;
    log(`代理请求: ${sanitizeUrlForLog(sanitizedTargetUrl)}`);

    const maxRetries = config.maxRetries;
    let retries = 0;

    const executeRequest = async () => {
      try {
        const result = await fetchUpstreamWithRedirects(sanitizedTargetUrl, {
          method: req.method,
          headersBuilder: currentUrl => {
            const headers = {
              'User-Agent': config.userAgent,
              Referer: getTargetReferer(currentUrl.href),
              Accept: '*/*'
            };
            // 拖动 MP4 进度与测速都依赖分段请求；携带 Range 时跳过 Accept-Encoding 防止上游压缩破坏字节范围
            if (range) {
              headers.Range = range;
            } else {
              headers['Accept-Encoding'] = 'gzip, deflate, br';
            }
            return headers;
          },
          timeout: config.timeout,
          signal: controller.signal,
          registerCleanup,
          onFinalResponse: upstream => {
            if (
              upstream.statusCode >= 500 &&
              upstream.statusCode < 600 &&
              retries < maxRetries &&
              shouldRetryProxyError(null, upstream.statusCode, controller.signal)
            ) {
              upstream.response.on('error', () => {});
              upstream.response.resume();
              upstream.response.destroy();
              upstream.destroyTransport();
              return { retry: true };
            }
            // 在收到上游最终响应的同一同步阶段立即绑定流事件并流式转发，消除跨 await 竞态
            streamUpstreamResponse(upstream, {
              req,
              res,
              controller,
              probe,
              range,
              isDisconnected: () => clientDisconnected,
              registerCleanup
            });
            return { handled: true };
          }
        });

        if (result?.retry) {
          retries++;
          log(`重试请求 (${retries}/${maxRetries}): ${sanitizeUrlForLog(targetUrl)}`);
          await waitRetryBackoff(controller.signal, RETRY_BACKOFF_MIN_MS, RETRY_BACKOFF_MAX_MS);
          return executeRequest();
        }
        return result;
      } catch (error) {
        if (retries < maxRetries && shouldRetryProxyError(error, 0, controller.signal)) {
          retries++;
          log(`重试请求 (${retries}/${maxRetries}): ${sanitizeUrlForLog(targetUrl)}`);
          await waitRetryBackoff(controller.signal, RETRY_BACKOFF_MIN_MS, RETRY_BACKOFF_MAX_MS);
          return executeRequest();
        }
        throw error;
      }
    };

    await executeRequest();
  } catch (error) {
    if (clientDisconnected || controller.signal.aborted || isAbortError(error, controller.signal)) {
      return;
    }
    if (isSsrfError(error)) {
      sendText(req, res, 400, errorText('无效的 URL', 'Bad Request'), proxyNoStoreHeaders);
      return;
    }
    console.error('代理请求错误:', error?.message || 'Unknown error');
    if (!res.headersSent) {
      sendText(req, res, 502, errorText('代理请求失败', 'Bad Gateway'), proxyNoStoreHeaders);
    }
  }
}

const handleApiV1Route = createNodeApiV1Handler({
  getApiKey: () => process.env.API_KEY || '',
  fetchText,
  fetchBinary,
  corsOrigin: config.corsOrigin,
  maxConcurrent: config.apiV1MaxConcurrent,
  stealthMode: config.stealthMode,
  methodNotAllowedMessage: errorText('API 只读，只接受 GET', 'Method Not Allowed'),
  busyMessage: errorText('服务繁忙，请稍后重试', 'Service Unavailable'),
  onStealthHidden: (req, res) => sendNotFound(req, res, { 'Cache-Control': 'no-store' })
});

function isSafeSearchRoute(rawPathname) {
  if (typeof rawPathname !== 'string' || !rawPathname.startsWith('/s=')) return false;
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(rawPathname);
  } catch {
    return false;
  }
  if (
    !decodedPath ||
    decodedPath.includes('\0') ||
    decodedPath.includes('\\') ||
    decodedPath.includes('//') ||
    decodedPath.includes('..') ||
    /%2e%2e|%252e/i.test(rawPathname)
  ) {
    return false;
  }
  return isSearchRoute(rawPathname, decodedPath);
}

async function handleRequest(req, res) {
  applySecurityHeaders(req, res);

  const rawTarget = String(req.url || '/');
  // 拒绝协议相对路径（如 //about.html），防止 new URL 将其解析为主机名
  if (!rawTarget.startsWith('/') || rawTarget.startsWith('//')) {
    sendNotFound(req, res);
    return;
  }

  const hashIndex = rawTarget.indexOf('#');
  const withoutHash = hashIndex === -1 ? rawTarget : rawTarget.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf('?');
  const rawPathname = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  const rawQuery = queryIndex === -1 ? '' : withoutHash.slice(queryIndex + 1);
  const searchParams = new URLSearchParams(rawQuery);

  // 页面渲染路由：启动时预渲染，绝不注入密码或 64 位哈希
  if ((req.method === 'GET' || req.method === 'HEAD') && (
    rawPathname === '/' ||
    rawPathname === '/index.html' ||
    rawPathname === '/player.html' ||
    rawPathname === '/diagnostics.html' ||
    isSafeSearchRoute(rawPathname)
  )) {
    const isPlayer = rawPathname === '/player.html';
    const isDiagnostics = rawPathname === '/diagnostics.html';
    const isSearchShortcut = rawPathname.startsWith('/s=');
    const stealthProtected = config.stealthMode && (isPlayer || isDiagnostics || isSearchShortcut);
    if (stealthProtected && !(await hasValidSession(req))) {
      sendNotFound(req, res, { 'Cache-Control': 'no-store' });
      return;
    }

    let pageName;
    switch (rawPathname) {
      case '/player.html':
        pageName = 'player.html';
        break;
      case '/diagnostics.html':
        pageName = 'diagnostics.html';
        break;
      default:
        pageName = 'index.html';
        break;
    }

    const cacheControl = stealthProtected ? 'private, no-store' : 'no-store';
    const cached = PRE_RENDERED_PAGES.get(pageName);
    if (cached) {
      const compressible = cached.buffer.length >= STATIC_COMPRESS_MIN_BYTES;
      const encoding = compressible ? negotiateStaticEncoding(req.headers['accept-encoding']) : null;

      let payload = cached.buffer;
      const extraHeaders = {
        'Cache-Control': cacheControl,
        ...(compressible ? { Vary: 'Accept-Encoding' } : {})
      };
      if (encoding) {
        if (!cached.compressed[encoding]) {
          cached.compressed[encoding] = await compressBuffer(cached.buffer, encoding);
        }
        if (res.writableEnded || res.destroyed) return;
        payload = cached.compressed[encoding];
        extraHeaders['Content-Encoding'] = encoding;
      }
      sendHtml(req, res, 200, payload, extraHeaders);
      return;
    }

    try {
      sendHtml(req, res, 200, renderPage(path.join(__dirname, pageName)), { 'Cache-Control': cacheControl });
    } catch (error) {
      console.error('页面渲染错误:', error?.message || 'Unknown error');
      sendText(req, res, 500, errorText('读取静态页面失败', 'Internal Server Error'));
    }
    return;
  }

  // 会话鉴权接口：使用 HttpOnly Cookie，绝不向页面注入密码或哈希
  if (rawPathname === '/api/auth/status') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(req, res, 405, { ok: false, error: errorText('不支持的请求方法', 'Method Not Allowed') }, { 'Cache-Control': 'no-store', Allow: 'GET, HEAD' });
      return;
    }
    const configured = Boolean(canonicalHash);
    const authenticated = configured ? await hasValidSession(req) : false;
    const payload = config.stealthMode && authenticated
      ? { configured, authenticated, stealth: true }
      : { configured, authenticated };
    sendJson(req, res, 200, payload, { 'Cache-Control': 'no-store' });
    return;
  }

  if (rawPathname === '/api/auth/login') {
    if (req.method !== 'POST') {
      sendJson(req, res, 405, { ok: false, error: errorText('不支持的请求方法', 'Method Not Allowed') }, { 'Cache-Control': 'no-store', Allow: 'POST' });
      return;
    }
    if (!canonicalHash) {
      sendJson(req, res, 503, { ok: false, error: errorText('服务器未配置访问密码', 'Service Unavailable') }, { 'Cache-Control': 'no-store' });
      return;
    }

    const clientIp = getClientIp(req);
    const limitState = loginFailureLimiter.check(clientIp);
    if (limitState.blocked) {
      sendJson(req, res, 429, { ok: false, error: errorText('登录尝试过于频繁，请稍后再试', 'Too Many Requests') }, {
        'Cache-Control': 'no-store',
        'Retry-After': String(limitState.retryAfter)
      });
      return;
    }

    const activeLogins = inFlightLogins.get(clientIp) || 0;
    if (activeLogins >= MAX_CONCURRENT_LOGINS_PER_IP) {
      sendJson(req, res, 429, { ok: false, error: errorText('登录请求过于频繁，请稍后再试', 'Too Many Requests') }, {
        'Cache-Control': 'no-store',
        'Retry-After': '1'
      });
      return;
    }

    if (!isJsonContentType(req.headers['content-type'])) {
      sendJson(req, res, 415, { ok: false, error: errorText('不支持的 Content-Type，请使用 application/json', 'Unsupported Media Type') }, {
        'Cache-Control': 'no-store'
      });
      return;
    }

    inFlightLogins.set(clientIp, activeLogins + 1);
    try {
      let body;
      try {
        body = await readJsonBody(req, AUTH_BODY_LIMIT_BYTES, AUTH_BODY_TIMEOUT_MS);
      } catch (error) {
        const status = error?.httpStatus === 413 ? 413 : (error?.httpStatus === 408 ? 408 : 400);
        const message = status === 413
          ? errorText('请求体过大', 'Payload Too Large')
          : (status === 408 ? errorText('请求超时', 'Request Timeout') : errorText('无效的请求体', 'Bad Request'));
        sendJson(req, res, status, { ok: false, error: message }, {
          'Cache-Control': 'no-store',
          ...(status === 413 || status === 408 ? { Connection: 'close' } : {})
        });
        return;
      }

      // 读完请求体后再次校验限流，关闭并发登录请求的 TOCTOU 竞争窗口
      const recheckState = loginFailureLimiter.check(clientIp);
      if (recheckState.blocked) {
        sendJson(req, res, 429, { ok: false, error: errorText('登录尝试过于频繁，请稍后再试', 'Too Many Requests') }, {
          'Cache-Control': 'no-store',
          'Retry-After': String(recheckState.retryAfter)
        });
        return;
      }

      const password = typeof body.password === 'string' ? body.password : '';
      const hash = typeof body.hash === 'string' ? body.hash : '';

      const valid = await verifyPasswordInput({ password, hash }, canonicalHash);
      if (!valid) {
        loginFailureLimiter.record(clientIp);
        sendJson(req, res, 401, { ok: false, error: errorText('密码错误', 'Unauthorized') }, { 'Cache-Control': 'no-store' });
        return;
      }

      loginFailureLimiter.reset(clientIp);
      const token = await createSessionToken(canonicalHash, Date.now(), SESSION_TTL_MS, config.sessionSecret);
      sendJson(req, res, 200, { ok: true }, {
        'Cache-Control': 'no-store',
        'Set-Cookie': buildSetCookieHeader(token, { secure: shouldSetSecureCookie(req) })
      });
    } finally {
      const remaining = (inFlightLogins.get(clientIp) || 1) - 1;
      if (remaining <= 0) inFlightLogins.delete(clientIp);
      else inFlightLogins.set(clientIp, remaining);
    }
    return;
  }

  if (rawPathname === '/api/auth/logout') {
    if (req.method !== 'POST') {
      sendJson(req, res, 405, { ok: false, error: errorText('不支持的请求方法', 'Method Not Allowed') }, { 'Cache-Control': 'no-store', Allow: 'POST' });
      return;
    }
    if (!isAllowedLogoutOrigin({
      origin: req.headers.origin,
      secFetchSite: req.headers['sec-fetch-site'],
      expectedOrigin: getExpectedRequestOrigin(req)
    })) {
      sendJson(req, res, 403, { ok: false, error: errorText('拒绝跨站退出登录请求', 'Forbidden') }, { 'Cache-Control': 'no-store' });
      return;
    }
    const headers = { 'Cache-Control': 'no-store' };
    if (shouldEmitLogoutClearCookie({ stealthMode: config.stealthMode, cookieHeader: req.headers.cookie || '' })) {
      headers['Set-Cookie'] = buildClearCookieHeader({ secure: shouldSetSecureCookie(req) });
    }
    sendJson(req, res, 200, { ok: true }, headers);
    return;
  }

  if (rawPathname.startsWith('/proxy/')) {
    await handleProxyRoute(req, res, rawPathname, searchParams);
    return;
  }

  if (rawPathname === '/api/v1' || rawPathname.startsWith('/api/v1/')) {
    await handleApiV1Route(req, res, withoutHash);
    return;
  }

  if (await tryServeAllowlistedStatic(req, res, rawPathname)) {
    return;
  }

  sendNotFound(req, res);
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(error => {
    console.error('服务器错误:', error?.message || 'Unknown error');
    if (!res.headersSent) {
      sendText(req, res, 500, errorText('服务器内部错误', 'Internal Server Error'));
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
});

// 显式拒绝 HTTP CONNECT，避免异常断开或误暴露隧道语义
attachConnectRejector(server, {
  allow: 'GET, HEAD, POST, OPTIONS',
  message: errorText('不支持 CONNECT 方法', 'Method Not Allowed')
});

server.requestTimeout = 30_000;
server.headersTimeout = 10_000;
server.keepAliveTimeout = 5_000;

let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`收到 ${signal}，正在关闭服务器...`);
  const forceTimer = setTimeout(() => {
    server.closeAllConnections?.();
    process.exit(0);
  }, 5000);
  forceTimer.unref?.();
  server.close(() => {
    clearTimeout(forceTimer);
    process.exit(0);
  });
  server.closeIdleConnections?.();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

server.listen(config.port, config.host, () => {
  const address = server.address();
  const listeningPort = typeof address === 'object' && address ? address.port : config.port;
  console.log(`服务器运行在 http://${config.host}:${listeningPort}`);
  if (canonicalHash) {
    console.log('用户登录密码已设置');
    if (!config.sessionSecret) {
      console.warn('警告: 已启用密码保护但未设置 SESSION_SECRET，建议配置至少 32 位随机 SESSION_SECRET 以增强会话签名安全性');
    }
  } else {
    console.log('警告: 未设置 PASSWORD 或 PASSWORD_HASH 环境变量，用户将被要求设置密码');
  }
  if (config.debug) {
    console.log('调试模式已启用');
    console.log('配置:', {
      ...config,
      password: config.password ? '******' : '',
      passwordHash: config.passwordHash ? '******' : '',
      sessionSecret: config.sessionSecret ? '******' : ''
    });
  }
});
