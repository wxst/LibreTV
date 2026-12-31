import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { stripUrlCredentialsAndHash } from './server-api/ssrf.mjs';
import {
  appendVaryValue,
  buildProxyCorsHeaders,
  isAllowedLogoutOrigin
} from './server-api/http-utils.mjs';
import { createRateLimiter } from './server-api/rate-limit.mjs';
import {
  buildDecoderChain,
  fetchText as nodeFetchText,
  fetchUpstreamWithRedirects,
  isAbortError,
  isAllowedTargetUrl,
  isSsrfError
} from './server-api/node-fetch.mjs';
import {
  DROPPED_PROXY_HEADERS,
  HSTS_HEADER,
  HTML_CSP,
  PERMISSIONS_POLICY,
  PROXY_CONTENT_SECURITY_POLICY,
  buildProxyCacheControl,
  getTargetReferer,
  isActiveContentMediaType,
  isUpstreamAuthStatus
} from './server-api/proxy-headers.mjs';
import {
  attachConnectRejector,
  createNodeApiV1Handler
} from './server-api/node-api-adapter.mjs';
import {
  M3U8_CONTENT_TYPE,
  M3U8_MAX_BYTES,
  M3U8_MAX_CACHE_TTL,
  M3U8_SNIFF_LIMIT,
  inspectM3u8Prefix,
  isM3u8ContentType,
  isM3u8Payload,
  rewriteM3u8Playlist,
  toProxyUrl
} from './server-api/hls-rewrite.mjs';
import {
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  resolvePasswordHash,
  parseCookies,
  createSessionToken,
  verifySessionToken,
  verifyPasswordInput,
  buildSetCookieHeader,
  buildClearCookieHeader,
  renderEnvInjection
} from './server-api/auth.mjs';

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

function parseBooleanEnv(raw) {
  return ['1', 'true', 'yes', 'on'].includes(String(raw ?? '').trim().toLowerCase());
}

function normalizeIpAddress(raw) {
  let ip = String(raw || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const zoneIndex = ip.indexOf('%');
  if (zoneIndex !== -1) ip = ip.slice(0, zoneIndex);
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice(7);
    if (net.isIPv4(mapped)) return mapped;
  }
  return ip;
}

function addLoopbackSubnets(blockList) {
  blockList.addSubnet('127.0.0.0', 8, 'ipv4');
  blockList.addAddress('::1', 'ipv6');
}

function addPrivateSubnets(blockList) {
  addLoopbackSubnets(blockList);
  blockList.addSubnet('10.0.0.0', 8, 'ipv4');
  blockList.addSubnet('172.16.0.0', 12, 'ipv4');
  blockList.addSubnet('192.168.0.0', 16, 'ipv4');
  blockList.addSubnet('fc00::', 7, 'ipv6');
  blockList.addSubnet('fe80::', 10, 'ipv6');
}

function parseTrustProxySetting(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value || value === 'auto') return { mode: 'loopback', list: null };
  if (['1', 'true', 'yes', 'on', '*'].includes(value)) return { mode: 'always', list: null };
  if (['0', 'false', 'no', 'off'].includes(value)) return { mode: 'never', list: null };

  const blockList = new net.BlockList();
  let count = 0;
  for (const rawEntry of value.split(',')) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (entry === 'loopback') {
      addLoopbackSubnets(blockList);
      count++;
      continue;
    }
    if (entry === 'private') {
      addPrivateSubnets(blockList);
      count++;
      continue;
    }
    const slash = entry.indexOf('/');
    if (slash !== -1) {
      const ipPart = normalizeIpAddress(entry.slice(0, slash));
      const prefixStr = entry.slice(slash + 1).trim();
      if (!/^\d+$/.test(prefixStr)) continue;
      const prefix = Number(prefixStr);
      const family = net.isIP(ipPart);
      if (family === 4 && prefix >= 0 && prefix <= 32) {
        blockList.addSubnet(ipPart, prefix, 'ipv4');
        count++;
      } else if (family === 6 && prefix >= 0 && prefix <= 128) {
        blockList.addSubnet(ipPart, prefix, 'ipv6');
        count++;
      }
      continue;
    }
    const ipPart = normalizeIpAddress(entry);
    const family = net.isIP(ipPart);
    if (family === 4) {
      blockList.addAddress(ipPart, 'ipv4');
      count++;
    } else if (family === 6) {
      blockList.addAddress(ipPart, 'ipv6');
      count++;
    }
  }
  if (count === 0) {
    console.warn(`警告: TRUST_PROXY 配置无效，已回退为拒绝转发头`);
    return { mode: 'never', list: null };
  }
  return { mode: 'list', list: blockList };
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

function parseCsvList(raw, fallback = '') {
  return String(raw ?? fallback)
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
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
  userAgent: process.env.USER_AGENT || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  debug: process.env.DEBUG === 'true'
};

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
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const SENSITIVE_QUERY_PARAM_RE = /^(?:x[-_]?)?(?:api[-_]?key|key|token|access[-_]?token|auth|authorization|secret|password|passwd|sig|signature)$/i;
const STEALTH_ROOT_FILES = new Set([
  'VERSION.txt',
  'about.html',
  'manifest.json',
  'cast.html',
  'watch.html',
  'offline.html',
  'service-worker.js'
]);

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);
const proxyCorsHeaders = buildProxyCorsHeaders(config.corsOrigin);
const proxyPreflightCorsHeaders = buildProxyCorsHeaders(config.corsOrigin, { preflight: true });

function withProxyCors(headers = {}) {
  if (!config.corsOrigin) return headers;
  const out = { ...headers };
  for (const [key, value] of Object.entries(proxyCorsHeaders)) {
    if (key.toLowerCase() === 'vary') {
      const existingKey = Object.keys(out).find(k => k.toLowerCase() === 'vary');
      const targetKey = existingKey || 'Vary';
      out[targetKey] = appendVaryValue(out[targetKey], value);
    } else {
      const existingKey = Object.keys(out).find(k => k.toLowerCase() === key.toLowerCase());
      if (existingKey && existingKey !== key) delete out[existingKey];
      out[key] = value;
    }
  }
  return out;
}

function waitRetryBackoff(signal, minMs = RETRY_BACKOFF_MIN_MS, maxMs = RETRY_BACKOFF_MAX_MS) {
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('请求已取消'), { name: 'AbortError', code: 'ERR_CANCELED' }));
  }
  const span = Math.max(0, maxMs - minMs);
  const delayMs = minMs + Math.floor(Math.random() * (span + 1));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('请求已取消'), { name: 'AbortError', code: 'ERR_CANCELED' }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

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
  return config.stealthMode ? neutralMessage : defaultMessage;
}

function sanitizeUrlForLog(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username) parsed.username = '***';
    if (parsed.password) parsed.password = '***';
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
        parsed.searchParams.set(key, '***');
      }
    }
    return parsed.href;
  } catch {
    return '[invalid-url]';
  }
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
  if (setting.mode === 'always') return true;
  if (setting.mode === 'never') return false;
  const raw = String(remoteAddress || '').trim().toLowerCase();
  const normalized = normalizeIpAddress(raw);
  if (!normalized) return false;
  if (setting.mode === 'loopback') {
    return LOOPBACK_ADDRESSES.has(raw) ||
      normalized === '::1' ||
      (net.isIPv4(normalized) && normalized.startsWith('127.'));
  }
  const family = net.isIP(normalized);
  if (family === 4) return setting.list.check(normalized, 'ipv4');
  if (family === 6) return setting.list.check(normalized, 'ipv6');
  return false;
}

function isTrustedProxy(req) {
  return isTrustedProxyAddress(req.socket?.remoteAddress);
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
  if (req.socket?.encrypted) return true;
  if (!isTrustedProxy(req)) return false;
  const protoHeader = String(req.headers['x-forwarded-proto'] || '').trim();
  if (!protoHeader) return false;
  const parts = protoHeader.split(',').map(part => part.trim().toLowerCase()).filter(Boolean);
  return parts[parts.length - 1] === 'https';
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
    return false;
  } catch {
    return true;
  }
}

function getExpectedRequestOrigin(req) {
  const rawHost = String(req.headers.host || '').trim();
  const explicitTrustProxy = config.trustProxy.mode === 'list' || config.trustProxy.mode === 'always';
  let host = rawHost;
  if (explicitTrustProxy && isTrustedProxy(req) && isInternalUpstreamHost(rawHost)) {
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
  if (!canonicalHash) return false;
  const cookies = parseCookies(req.headers.cookie || '');
  const token = cookies[SESSION_COOKIE_NAME];
  if (!token) return false;
  return verifySessionToken(token, canonicalHash, Date.now(), config.sessionSecret);
}

function applySecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
  if (isSecureRequest(req)) {
    res.setHeader('Strict-Transport-Security', HSTS_HEADER);
  }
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
  sendText(req, res, 404, errorText('页面未找到', 'Not Found'), headers);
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

function isJsonContentType(rawHeader) {
  const mediaType = String(rawHeader || '').split(';')[0].trim().toLowerCase();
  return mediaType === 'application/json' || /^application\/[a-z0-9.+-]+\+json$/.test(mediaType);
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
  const extra = parseCsvList(process.env.FILTERED_HEADERS, '');
  const headers = {};
  for (const [key, value] of Object.entries(upstreamHeaders || {})) {
    const lowerKey = key.toLowerCase();
    if (DROPPED_PROXY_HEADERS.has(lowerKey) || extra.includes(lowerKey) || value === undefined) continue;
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
    delete headers.etag;
    delete headers['content-md5'];
    delete headers['accept-ranges'];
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
  headers['x-content-type-options'] = 'nosniff';
  headers['content-security-policy'] = PROXY_CONTENT_SECURITY_POLICY;
  return withProxyCors(headers);
}

function readSniffSample(chunks, limit = M3U8_SNIFF_LIMIT) {
  if (chunks.length === 1) return chunks[0];
  const sample = Buffer.allocUnsafe(limit);
  let offset = 0;
  for (const chunk of chunks) {
    const copyLen = Math.min(chunk.length, limit - offset);
    if (copyLen > 0) {
      chunk.copy(sample, offset, 0, copyLen);
      offset += copyLen;
    }
    if (offset >= limit) break;
  }
  return offset === limit ? sample : sample.subarray(0, offset);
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
  const { response: upstreamRes, destroyTransport, statusCode, finalUrl } = upstream;
  const maxBytes = probe ? Math.min(config.proxyMaxBytes, PROBE_MAX_BYTES) : config.proxyMaxBytes;
  const isRangeRequest = Boolean(range);

  let finished = false;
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

  const destroyAll = () => {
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
      sendText(req, res, 502, errorText('上游资源鉴权失败', 'Bad Gateway'), withProxyCors({ 'Cache-Control': 'no-store' }));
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
      sendText(req, res, 502, errorText('上游响应流中断', 'Bad Gateway'), withProxyCors({ 'Cache-Control': 'no-store' }));
    } else if (!res.destroyed) {
      res.destroy();
    }
    return;
  }

  const chain = buildDecoderChain(
    upstreamRes,
    upstreamRes.headers?.['content-encoding']
  );
  const { stream: activeStream, codings, unsupported } = chain;
  decoders = chain.decoders;
  const isCompressed = codings.length > 0;

  if (unsupported) {
    finished = true;
    controller.abort();
    destroyAll();
    if (!res.headersSent) {
      sendText(req, res, 502, errorText('不支持的内容编码', 'Bad Gateway'), withProxyCors({ 'Cache-Control': 'no-store' }));
    } else if (!res.destroyed) {
      res.destroy();
    }
    return;
  }

  const declaredLength = parseDeclaredContentLength(upstreamRes.headers?.['content-length']);
  // 测速探针 (?probe=1) 遇到忽略 Range 且返回 >2 MiB 的上游时，与 CF 版保持一致：流式截断于 2 MiB 而非直接 413
  if (!probe && declaredLength !== null && declaredLength > maxBytes) {
    finished = true;
    controller.abort();
    destroyAll();
    if (!res.headersSent) {
      sendText(req, res, 413, errorText('响应内容超过大小限制', 'Payload Too Large'), withProxyCors({ 'Cache-Control': 'no-store' }));
    } else if (!res.destroyed) {
      res.destroy();
    }
    return;
  }

  const upstreamContentType = String(upstreamRes.headers?.['content-type'] || '');
  const declaredM3u8ContentType = isM3u8ContentType(upstreamContentType);
  const m3u8MaxBytes = Math.min(maxBytes, M3U8_MAX_BYTES);
  const canRewriteM3u8 =
    req.method !== 'HEAD' &&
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
      sendText(req, res, 413, errorText('响应内容超过大小限制', 'Payload Too Large'), withProxyCors({ 'Cache-Control': 'no-store' }));
    } else if (!res.destroyed) {
      res.destroy();
    }
    return;
  }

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
      sendText(req, res, 413, errorText('响应内容超过大小限制', 'Payload Too Large'), withProxyCors({ 'Cache-Control': 'no-store' }));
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
      sendText(req, res, 502, errorText('上游响应不是有效的 M3U8 播放列表', 'Bad Gateway'), withProxyCors({ 'Cache-Control': 'no-store' }));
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
      sendText(req, res, 502, errorText('上游响应流中断', 'Bad Gateway'), withProxyCors({ 'Cache-Control': 'no-store' }));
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
  activeStream.on('error', handleStreamError);

  res.on('error', () => {
    if (finished) return;
    finished = true;
    controller.abort();
    destroyAll();
  });

  if (req.method === 'HEAD') {
    finished = true;
    writeResponseHeaders();
    res.end();
    destroyAll();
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
      const verdict = inspectM3u8Prefix(readSniffSample(bufferedChunks));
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
          destroyAll();
          return;
        }
      }
      if (declaredM3u8ContentType) {
        if (!res.headersSent) {
          sendText(req, res, 502, errorText('上游响应不是有效的 M3U8 播放列表', 'Bad Gateway'), withProxyCors({ 'Cache-Control': 'no-store' }));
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
      destroyAll();
      return;
    }
    writeResponseHeaders();
    res.end();
    destroyAll();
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

// 严格静态资源白名单：仅允许显式公开的目录与根文件，拒绝路径穿越、点文件、尾随斜杠及服务端源码/配置。
const ALLOWED_STATIC_DIRS = new Set(['css', 'js', 'libs', 'image', 'download']);
const LONG_CACHE_DIRS = new Set(['libs', 'image']);
const ALLOWED_ROOT_FILES = new Set([
  'about.html',
  'cast.html',
  'watch.html',
  'offline.html',
  'manifest.json',
  'service-worker.js',
  'robots.txt',
  'VERSION.txt'
]);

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

async function serveStaticFile(req, res, realFile, cacheControl) {
  let stat;
  try {
    stat = fs.statSync(realFile);
    if (!stat.isFile()) {
      sendNotFound(req, res);
      return;
    }
  } catch {
    sendNotFound(req, res);
    return;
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
    res.setHeader('Content-Encoding', encoding);
    if (stat.size <= STATIC_COMPRESS_CACHE_MAX_FILE_BYTES) {
      let compressed;
      try {
        compressed = await getCompressedStaticFile(realFile, stat, encoding);
      } catch {
        if (!res.headersSent) sendNotFound(req, res);
        else if (!res.destroyed) res.destroy();
        return;
      }
      if (res.writableEnded || res.destroyed) return;
      res.setHeader('Content-Length', String(compressed.length));
      res.statusCode = 200;
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(compressed);
      }
      return;
    }

    res.statusCode = 200;
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(realFile);
    const compressor = encoding === 'br'
      ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
      : zlib.createGzip({ level: 6 });
    const destroyStreams = () => {
      if (!stream.destroyed) stream.destroy();
      if (!compressor.destroyed) compressor.destroy();
    };
    res.on('close', destroyStreams);
    const onStreamError = () => {
      destroyStreams();
      if (!res.headersSent) {
        sendNotFound(req, res);
      } else if (!res.destroyed) {
        res.destroy();
      }
    };
    stream.on('error', onStreamError);
    compressor.on('error', onStreamError);
    stream.pipe(compressor).pipe(res);
    return;
  }

  res.setHeader('Content-Length', String(stat.size));
  res.statusCode = 200;

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(realFile);
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.on('error', () => {
    if (!res.headersSent) {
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
    let realFile;
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) {
        sendNotFound(req, res);
        return true;
      }
      realFile = fs.realpathSync(candidate);
    } catch {
      sendNotFound(req, res);
      return true;
    }
    if (path.dirname(realFile) !== ROOT_REALPATH || !ALLOWED_ROOT_FILES.has(path.basename(realFile))) {
      sendNotFound(req, res);
      return true;
    }
    await serveStaticFile(req, res, realFile, stealthProtected ? 'private, no-store' : 'no-cache');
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
    let realFile;
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) {
        sendNotFound(req, res);
        return true;
      }
      realFile = fs.realpathSync(candidate);
    } catch {
      sendNotFound(req, res);
      return true;
    }
    if (!realFile.startsWith(realBase + path.sep)) {
      sendNotFound(req, res);
      return true;
    }
    const safeRelPath = path.relative(realBase, realFile).split(path.sep).join('/');
    if (!safeRelPath || safeRelPath.startsWith('..') || safeRelPath.split('/').some(seg => seg.startsWith('.'))) {
      sendNotFound(req, res);
      return true;
    }

    const cacheControl = stealthProtected
      ? 'private, no-store'
      : (LONG_CACHE_DIRS.has(topDir) ? `public, max-age=${CACHE_MAX_AGE_SECONDS}` : 'no-cache');
    await serveStaticFile(req, res, realFile, cacheControl);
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
    const preflightHeaders = {
      ...proxyPreflightCorsHeaders,
      'Cache-Control': 'no-store'
    };
    for (const [key, value] of Object.entries(preflightHeaders)) {
      res.setHeader(key, value);
    }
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
      withProxyCors({ Allow: 'GET, HEAD, OPTIONS', 'Cache-Control': 'no-store' })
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
      }, withProxyCors({ 'Cache-Control': 'no-store' }));
      return;
    }

    // 单 IP 代理频率限制
    const clientIp = getClientIp(req);
    const rateState = proxyRateLimiter.consume(clientIp);
    if (rateState.blocked) {
      sendJson(req, res, 429, {
        success: false,
        error: errorText('代理请求过于频繁，请稍后再试', 'Too Many Requests')
      }, withProxyCors({
        'Cache-Control': 'no-store',
        'Retry-After': String(rateState.retryAfter)
      }));
      return;
    }

    const encodedUrl = rawPathname.slice('/proxy/'.length);
    if (!encodedUrl || encodedUrl.includes('/')) {
      sendNotFound(req, res, withProxyCors({ 'Cache-Control': 'no-store' }));
      return;
    }

    let targetUrl;
    try {
      targetUrl = decodeURIComponent(encodedUrl);
    } catch {
      sendText(req, res, 400, errorText('无效的 URL', 'Bad Request'), withProxyCors({ 'Cache-Control': 'no-store' }));
      return;
    }

    const probe = searchParams.get('probe') === '1';
    const rawRange = String(req.headers.range || '');
    // 测速只读开头至多 2 MiB，与 Cloudflare 版代理一致
    if (probe) {
      const rangeEnd = /^bytes=0-(\d+)$/.exec(rawRange);
      if (!rangeEnd || Number(rangeEnd[1]) > PROBE_MAX_BYTES - 1) {
        sendText(req, res, 400, errorText('无效的测速范围', 'Bad Request'), withProxyCors({ 'Cache-Control': 'no-store' }));
        return;
      }
    }
    // 非 probe 的开放区间/超大单段 Range 改写为有界分片窗口，避免 >50 MiB MP4 触发 413 断流
    const range = probe ? rawRange : clampProxyRangeHeader(rawRange, config.proxyMaxBytes);

    if (!isAllowedTargetUrl(targetUrl)) {
      sendText(req, res, 400, errorText('无效的 URL', 'Bad Request'), withProxyCors({ 'Cache-Control': 'no-store' }));
      return;
    }

    const sanitizedTargetUrl = stripUrlCredentialsAndHash(targetUrl).href;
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
          await waitRetryBackoff(controller.signal);
          return executeRequest();
        }
        return result;
      } catch (error) {
        if (retries < maxRetries && shouldRetryProxyError(error, 0, controller.signal)) {
          retries++;
          log(`重试请求 (${retries}/${maxRetries}): ${sanitizeUrlForLog(targetUrl)}`);
          await waitRetryBackoff(controller.signal);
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
      sendText(req, res, 400, errorText('无效的 URL', 'Bad Request'), withProxyCors({ 'Cache-Control': 'no-store' }));
      return;
    }
    console.error('代理请求错误:', error?.message || 'Unknown error');
    if (!res.headersSent) {
      sendText(req, res, 502, errorText('代理请求失败', 'Bad Gateway'), withProxyCors({ 'Cache-Control': 'no-store' }));
    }
  }
}

const handleApiV1Route = createNodeApiV1Handler({
  getApiKey: () => process.env.API_KEY || '',
  fetchText,
  corsOrigin: config.corsOrigin,
  maxConcurrent: config.apiV1MaxConcurrent,
  stealthMode: config.stealthMode,
  methodNotAllowedMessage: errorText('API 只读，只接受 GET', 'Method Not Allowed'),
  busyMessage: errorText('服务繁忙，请稍后重试', 'Service Unavailable'),
  onStealthHidden: (req, res) => sendNotFound(req, res, { 'Cache-Control': 'no-store' })
});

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
    (rawPathname.startsWith('/s=') && rawPathname.length > 3 && !rawPathname.slice(3).includes('/'))
  )) {
    const isDiagnostics = rawPathname === '/diagnostics.html';
    const isSearchShortcut = rawPathname.startsWith('/s=');
    const stealthProtected = config.stealthMode && (isDiagnostics || isSearchShortcut);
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
    const cookies = parseCookies(req.headers.cookie || '');
    const headers = { 'Cache-Control': 'no-store' };
    if (!config.stealthMode || Boolean(cookies[SESSION_COOKIE_NAME])) {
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
