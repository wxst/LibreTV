import { resolvePasswordHash, renderEnvInjection } from '../server-api/auth.mjs';
import { isHttpsWebRequest } from '../server-api/http-utils.mjs';
import {
  HTML_CSP,
  HSTS_HEADER,
  PERMISSIONS_POLICY,
  isNullBodyStatus
} from '../server-api/proxy-headers.mjs';

const STATIC_HTML_CACHE_CONTROL = 'public, max-age=300';

// 含 window.__ENV__.PASSWORD = "{{PASSWORD}}" 注入的入口 HTML（需剥离条件请求头并强 no-store）
const ENV_INJECTED_HTML_PATHS = new Set([
  '/',
  '/index.html',
  '/player.html',
  '/player',
  '/diagnostics.html',
  '/diagnostics'
]);

// 不含 {{PASSWORD}} 注入的纯静态 HTML（允许 304 协商复用与短缓存，同时保留全套安全头）
const STATIC_HTML_PATHS = new Set([
  '/about.html',
  '/about',
  '/watch.html',
  '/watch',
  '/cast.html',
  '/cast',
  '/offline.html',
  '/offline'
]);

const ALLOWED_HTML_PATHS = new Set([
  ...ENV_INJECTED_HTML_PATHS,
  ...STATIC_HTML_PATHS
]);

const ALLOWED_STATIC_PATHS = new Set([
  '/manifest.json',
  '/robots.txt',
  '/service-worker.js',
  '/VERSION.txt'
]);

const ALLOWED_PREFIXES = ['/js/', '/css/', '/libs/', '/image/', '/download/'];

function applyBaselineSecurityHeaders(headers, request, parsedUrl = null) {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'SAMEORIGIN');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Permissions-Policy', PERMISSIONS_POLICY);
  if (isHttpsWebRequest(request, parsedUrl)) {
    headers.set('Strict-Transport-Security', HSTS_HEADER);
  }
}

function notFoundResponse(request, parsedUrl = null) {
  const headers = new Headers({
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  applyBaselineSecurityHeaders(headers, request, parsedUrl);
  return new Response(request?.method === 'HEAD' ? null : 'Not Found', { status: 404, headers });
}

function hasUnsafePathSequence(pathname, decodedPath) {
  if (
    !decodedPath ||
    decodedPath.includes('\0') ||
    decodedPath.includes('\\') ||
    decodedPath.includes('//') ||
    decodedPath.includes('..') ||
    /%2e%2e|%252e/i.test(pathname)
  ) {
    return true;
  }
  const segments = decodedPath.split('/').slice(1);
  return segments.some(seg => seg === '.' || seg.startsWith('.'));
}

function isSearchRoute(pathname, decodedPath) {
  return (
    pathname.startsWith('/s=') &&
    pathname.length > 3 &&
    !pathname.slice(3).includes('/') &&
    !decodedPath.slice(3).includes('/')
  );
}

function isEnvInjectedHtmlPath(pathname, decodedPath) {
  return ENV_INJECTED_HTML_PATHS.has(pathname) || isSearchRoute(pathname, decodedPath);
}

function isAllowedApiPath(pathname, decodedPath) {
  if (hasUnsafePathSequence(pathname, decodedPath)) {
    return false;
  }
  const matches = value => (
    value === '/api/auth' ||
    value.startsWith('/api/auth/') ||
    value === '/api/v1' ||
    value.startsWith('/api/v1/')
  );
  return matches(pathname) && matches(decodedPath);
}

function isAllowedRuntimePath(pathname, decodedPath) {
  if (hasUnsafePathSequence(pathname, decodedPath)) {
    return false;
  }
  if (ALLOWED_HTML_PATHS.has(pathname) || ALLOWED_STATIC_PATHS.has(pathname)) {
    return true;
  }
  if (isSearchRoute(pathname, decodedPath)) {
    return true;
  }
  if (decodedPath.endsWith('/')) {
    return false;
  }
  return ALLOWED_PREFIXES.some(prefix => pathname.startsWith(prefix) && pathname.length > prefix.length);
}

export async function onRequest(context) {
  const { request, env = {}, next } = context;

  let parsedUrl = null;
  let pathname = null;
  let decodedPath = null;
  if (request) {
    try {
      parsedUrl = new URL(request.url);
      pathname = parsedUrl.pathname;
    } catch {
      return notFoundResponse(request);
    }

    if (pathname === '/proxy' || pathname.startsWith('/proxy/')) {
      return next();
    }

    if (pathname === '/api' || pathname.startsWith('/api/')) {
      let apiDecoded;
      try {
        apiDecoded = decodeURIComponent(pathname);
      } catch {
        return notFoundResponse(request, parsedUrl);
      }
      if (!isAllowedApiPath(pathname, apiDecoded)) {
        return notFoundResponse(request, parsedUrl);
      }
      return next();
    }

    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      return notFoundResponse(request, parsedUrl);
    }

    if (!isAllowedRuntimePath(pathname, decodedPath)) {
      return notFoundResponse(request, parsedUrl);
    }
  }

  const needsEnvInjection = pathname === null || isEnvInjectedHtmlPath(pathname, decodedPath);
  const isPureStaticHtml = pathname !== null && STATIC_HTML_PATHS.has(pathname);

  let nextRequest = request;
  if (request && pathname !== null && needsEnvInjection) {
    const reqHeaders = new Headers(request.headers);
    reqHeaders.delete('if-none-match');
    reqHeaders.delete('if-modified-since');
    nextRequest = new Request(request, { headers: reqHeaders });
  }

  const response = await (nextRequest !== request ? next(nextRequest) : next());
  const contentType = response.headers.get('content-type') || '';
  const mediaType = contentType.split(';', 1)[0].trim().toLowerCase();
  const emptyStatus = isNullBodyStatus(response.status);

  if (!needsEnvInjection && !isPureStaticHtml && mediaType === 'text/html') {
    await response.body?.cancel?.().catch(() => {});
    return notFoundResponse(request, parsedUrl);
  }

  if (needsEnvInjection && mediaType === 'text/html' && !emptyStatus) {
    const html = await response.text();
    const canonicalHash = await resolvePasswordHash({
      password: env.PASSWORD || '',
      passwordHash: env.PASSWORD_HASH || ''
    });
    // SESSION_SECRET 仅在服务端会话签名/校验阶段使用，不注入 HTML。
    const rendered = renderEnvInjection(html, {
      passwordConfigured: Boolean(canonicalHash)
    });

    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('etag');
    headers.delete('last-modified');
    headers.set('Cache-Control', 'no-store');
    headers.set('Content-Security-Policy', HTML_CSP);
    applyBaselineSecurityHeaders(headers, request, parsedUrl);
    return new Response(request?.method === 'HEAD' ? null : rendered, {
      headers,
      status: response.status,
      statusText: response.statusText
    });
  }

  const headers = new Headers(response.headers);
  if (isPureStaticHtml) {
    if (response.status === 200 || response.status === 304) {
      headers.set('Cache-Control', STATIC_HTML_CACHE_CONTROL);
    } else if (response.status >= 400) {
      headers.set('Cache-Control', 'no-store');
    }
    if (mediaType === 'text/html' || response.status === 304) {
      headers.set('Content-Security-Policy', HTML_CSP);
    }
  }
  applyBaselineSecurityHeaders(headers, request, parsedUrl);
  if (emptyStatus || request?.method === 'HEAD') {
    await response.body?.cancel?.().catch(() => {});
    return new Response(null, {
      headers,
      status: response.status,
      statusText: response.statusText
    });
  }
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText
  });
}
