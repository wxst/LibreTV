// 零依赖跨运行时代理响应头净化模块：不使用 node:* 内置模块，兼容 Node 20+ 与 Cloudflare Workers。
import { stripUrlCredentialsAndHash } from './ssrf.mjs';

// 代理返回的内容出现在本站域名下：必须剥离上游可能污染本站源状态、覆写安全头或破坏分块传输的响应头。
export const DROPPED_PROXY_HEADER_LIST = Object.freeze([
  // 源状态与浏览器行为控制
  'set-cookie',
  'service-worker-allowed',
  'clear-site-data',
  'refresh',
  'link',
  'www-authenticate',
  // 安全策略与隔离头（由 LibreTV 自行强制下发，禁止上游覆写或注入上报策略）
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'strict-transport-security',
  'referrer-policy',
  'permissions-policy',
  'cross-origin-opener-policy',
  'cross-origin-embedder-policy',
  'cross-origin-resource-policy',
  'nel',
  'report-to',
  'reporting-endpoints',
  // 跨域与缓存控制（由代理按站点策略重算）
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-expose-headers',
  'cache-control',
  'pragma',
  'expires',
  // 传输编码与逐跳（hop-by-hop）头
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'trailers',
  'proxy-authenticate',
  'proxy-authorization'
]);

export const DROPPED_PROXY_HEADERS = new Set(DROPPED_PROXY_HEADER_LIST);

export const HSTS_HEADER = 'max-age=31536000; includeSubDomains';
export const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=()';
export const HTML_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; media-src 'self' blob: https: http:; connect-src 'self' https: http: blob: data:; worker-src 'self' blob:; frame-ancestors 'self'; base-uri 'self'; object-src 'none'";
export const PROXY_CONTENT_SECURITY_POLICY = "sandbox; default-src 'none'";
export const ACTIVE_CONTENT_MEDIA_TYPE_RE = /(?:html|xml|javascript|ecmascript)/i;
export const NO_STORE_CONTENT_TYPE_RE = /json|xml|text\/event-stream/i;
export const UPSTREAM_AUTH_STATUSES = Object.freeze(new Set([401, 407]));
export const NULL_BODY_STATUSES = Object.freeze(new Set([204, 205, 304]));
const MAX_AGE_DIRECTIVE_RE = /^max-age\s*=\s*"?(\d+)"?$/i;
const CACHE_DIRECTIVE_RE = /^([a-z0-9-]+)(?:\s*=\s*(.*))?$/i;

export function isUpstreamAuthStatus(status) {
  return UPSTREAM_AUTH_STATUSES.has(Number(status));
}

export function isNullBodyStatus(status) {
  return NULL_BODY_STATUSES.has(Number(status));
}

export function getMediaType(contentType) {
  return String(contentType || '').split(';')[0].trim().toLowerCase();
}

export function isActiveContentMediaType(contentType) {
  const mediaType = getMediaType(contentType);
  return ACTIVE_CONTENT_MEDIA_TYPE_RE.test(mediaType) && mediaType !== 'image/svg+xml';
}

export function isNoStoreContentType(contentType) {
  return NO_STORE_CONTENT_TYPE_RE.test(getMediaType(contentType));
}

export function isLikelyApiUrl(urlString) {
  if (!urlString) return false;
  try {
    const parsed = urlString instanceof URL ? urlString : new URL(String(urlString));
    const pathname = parsed.pathname.toLowerCase();
    if (pathname.includes('/api') || pathname.includes('provide/vod')) {
      return true;
    }
    const ac = (parsed.searchParams.get('ac') || '').trim().toLowerCase();
    return ac === 'videolist' || ac === 'detail';
  } catch {
    return false;
  }
}

export function parseMaxAgeSeconds(cacheControl) {
  const raw = Array.isArray(cacheControl) ? cacheControl.join(', ') : String(cacheControl || '').trim();
  if (!raw) return null;
  let minValue = null;
  for (const part of raw.split(',')) {
    const match = MAX_AGE_DIRECTIVE_RE.exec(part.trim());
    if (!match) continue;
    const rawSecs = Number(match[1]);
    const secs = Number.isSafeInteger(rawSecs) ? rawSecs : Number.MAX_SAFE_INTEGER;
    if (secs >= 0) {
      minValue = minValue === null ? secs : Math.min(minValue, secs);
    }
  }
  return minValue;
}

export function normalizePrivateCacheControl(value, fallback = 'private, no-cache', { maxAgeCap } = {}) {
  const raw = Array.isArray(value) ? value.join(', ') : String(value || '').trim();
  if (!raw) return fallback;
  const directives = raw
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);
  if (directives.some(d => {
    const parsed = CACHE_DIRECTIVE_RE.exec(d);
    return (parsed ? parsed[1] : d).toLowerCase() === 'no-store';
  })) {
    return 'no-store';
  }
  const hasCap = typeof maxAgeCap === 'number' && Number.isFinite(maxAgeCap) && maxAgeCap >= 0;
  const capSecs = hasCap ? Math.floor(maxAgeCap) : null;
  const safeDirectives = [];
  for (const directive of directives) {
    const parsed = CACHE_DIRECTIVE_RE.exec(directive);
    const name = (parsed ? parsed[1] : directive).toLowerCase();
    const rawVal = parsed && parsed[2] !== undefined ? parsed[2].trim() : null;
    if (
      name === 'public' ||
      name === 'private' ||
      name === 's-maxage' ||
      name === 'proxy-revalidate'
    ) {
      continue;
    }
    if (name === 'max-age' && capSecs !== null && rawVal !== null) {
      const digits = /^"(\d+)"$/.exec(rawVal)?.[1] ?? (/^\d+$/.test(rawVal) ? rawVal : null);
      if (digits !== null) {
        const secs = Number(digits);
        if (!Number.isSafeInteger(secs) || secs > capSecs) {
          safeDirectives.push(`max-age=${capSecs}`);
          continue;
        }
      }
    }
    safeDirectives.push(directive);
  }
  if (safeDirectives.length === 0) {
    return fallback;
  }
  return `private, ${safeDirectives.join(', ')}`;
}

export function buildProxyCacheControl(upstreamCacheControl, {
  statusCode = 200,
  contentType = '',
  mediaType = '',
  finalUrl = '',
  probe = false,
  range = false,
  fallback = 'private, no-cache',
  maxAgeCap = null
} = {}) {
  if (probe || range || !statusCode || statusCode < 200 || statusCode >= 400) {
    return 'no-store';
  }
  const resolvedType = contentType || mediaType;
  if (isNoStoreContentType(resolvedType) || isLikelyApiUrl(finalUrl)) {
    return 'no-store';
  }
  return normalizePrivateCacheControl(upstreamCacheControl, fallback, { maxAgeCap });
}

export function resolveKvCacheTtl(upstreamCacheControl, { maxTtl = 86400, minTtl = 60 } = {}) {
  const cap = Number.isFinite(maxTtl) ? Math.floor(maxTtl) : 0;
  const floor = Number.isFinite(minTtl) && minTtl > 0 ? Math.floor(minTtl) : 60;
  if (cap < floor) return 0;
  const raw = Array.isArray(upstreamCacheControl)
    ? upstreamCacheControl.join(', ')
    : String(upstreamCacheControl || '').trim();
  if (raw && /\b(?:no-store|no-cache|private)\b/i.test(raw)) {
    return 0;
  }
  const maxAge = parseMaxAgeSeconds(raw);
  if (maxAge !== null) {
    if (maxAge < floor) return 0;
    return Math.min(maxAge, cap);
  }
  if (raw && /\bmust-revalidate\b/i.test(raw)) {
    return 0;
  }
  return cap;
}

export function hasNonIdentityEncoding(contentEncoding) {
  const raw = Array.isArray(contentEncoding)
    ? contentEncoding.join(',')
    : String(contentEncoding || '');
  return raw
    .split(',')
    .map(part => part.trim().toLowerCase())
    .some(part => part && part !== 'identity');
}

export function stripTransformedValidators(headers) {
  if (!headers || typeof headers !== 'object') return headers;
  const names = ['ETag', 'Content-MD5', 'Accept-Ranges'];
  if (typeof headers.delete === 'function') {
    for (const name of names) headers.delete(name);
    return headers;
  }
  if (typeof headers.removeHeader === 'function') {
    for (const name of names) headers.removeHeader(name);
    return headers;
  }
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'etag' || lower === 'content-md5' || lower === 'accept-ranges') {
      delete headers[key];
    }
  }
  return headers;
}

/**
 * 统一解析 `/proxy/<encodedUrl>` 路径：
 * - 缺少前缀、空载荷或包含未编码 `/` 返回 `{ ok: false, reason: 'not_found' }`；
 * - 百分号解码失败返回 `{ ok: false, reason: 'invalid_encoding' }`；
 * - 非 http(s) URL 或解析失败返回 `{ ok: false, reason: 'invalid_url' }`；
 * - 成功返回 `{ ok: true, targetUrl, rawUrl }`（`targetUrl` 已剥离凭据与 hash）。
 */
export function parseProxyTargetPath(pathname) {
  const raw = String(pathname || '');
  if (!raw.startsWith('/proxy/')) {
    return { ok: false, reason: 'not_found', targetUrl: null, rawUrl: null };
  }
  const encodedUrl = raw.slice('/proxy/'.length);
  if (!encodedUrl || encodedUrl.includes('/')) {
    return { ok: false, reason: 'not_found', targetUrl: null, rawUrl: null };
  }
  let decodedUrl;
  try {
    decodedUrl = decodeURIComponent(encodedUrl);
  } catch {
    return { ok: false, reason: 'invalid_encoding', targetUrl: null, rawUrl: null };
  }
  if (!/^https?:\/\//i.test(decodedUrl)) {
    return { ok: false, reason: 'invalid_url', targetUrl: null, rawUrl: decodedUrl };
  }
  try {
    const targetUrl = stripUrlCredentialsAndHash(decodedUrl).href;
    return { ok: true, reason: null, targetUrl, rawUrl: decodedUrl };
  } catch {
    return { ok: false, reason: 'invalid_url', targetUrl: null, rawUrl: decodedUrl };
  }
}

export function getTargetReferer(targetUrl) {
  const target = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  if (target.hostname.endsWith('doubanio.com')) {
    return 'https://movie.douban.com/';
  }
  return `${target.origin}/`;
}

function setBaselineHeader(target, name, value) {
  if (typeof target.set === 'function') {
    target.set(name, value);
    return;
  }
  if (typeof target.setHeader === 'function') {
    target.setHeader(name, value);
    return;
  }
  const lower = name.toLowerCase();
  for (const existingKey of Object.keys(target)) {
    if (existingKey.toLowerCase() === lower && existingKey !== name) {
      delete target[existingKey];
    }
  }
  target[name] = value;
}

/**
 * 零依赖跨运行时基线安全头辅助函数：兼容 Web Headers、Node ServerResponse 及普通键值对象。
 * 默认附带 X-Content-Type-Options / X-Frame-Options: DENY / Referrer-Policy / Permissions-Policy，
 * 按需在 HTTPS 下注入 HSTS、在错误响应上注入 Cache-Control: no-store。
 */
export function applyBaselineSecurityHeaders(headers = {}, {
  isHttps = false,
  includeNoStore = false,
  frameOptions = 'DENY',
  contentSecurityPolicy = ''
} = {}) {
  const target = headers && typeof headers === 'object' ? headers : {};
  setBaselineHeader(target, 'X-Content-Type-Options', 'nosniff');
  if (frameOptions) {
    setBaselineHeader(target, 'X-Frame-Options', frameOptions);
  }
  setBaselineHeader(target, 'Referrer-Policy', 'no-referrer');
  setBaselineHeader(target, 'Permissions-Policy', PERMISSIONS_POLICY);
  if (contentSecurityPolicy) {
    setBaselineHeader(target, 'Content-Security-Policy', contentSecurityPolicy);
  }
  if (isHttps) {
    setBaselineHeader(target, 'Strict-Transport-Security', HSTS_HEADER);
  }
  if (includeNoStore) {
    setBaselineHeader(target, 'Cache-Control', 'no-store');
  }
  return target;
}
