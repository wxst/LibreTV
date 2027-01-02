import { resolvePasswordHash, renderEnvInjection } from '../server-api/auth.mjs';
import { isHttpsWebRequest } from '../server-api/http-utils.mjs';
import {
  HTML_CSP,
  applyBaselineSecurityHeaders,
  isNullBodyStatus
} from '../server-api/proxy-headers.mjs';
import {
  ALLOWED_HTML_PATH_SET,
  ALLOWED_STATIC_PATH_SET,
  ALLOWED_STATIC_PREFIXES,
  ENV_INJECTED_HTML_PATH_SET,
  STATIC_HTML_PATH_SET,
  isSearchRoute,
  isStealthMode,
  isStealthProtectedPath,
  verifyWebRequestSession
} from '../server-api/runtime-policy.mjs';

const STATIC_HTML_CACHE_CONTROL = 'public, max-age=300';

function applyMiddlewareSecurityHeaders(headers, request, parsedUrl = null, options = {}) {
  return applyBaselineSecurityHeaders(headers, {
    isHttps: isHttpsWebRequest(request, parsedUrl),
    frameOptions: 'SAMEORIGIN',
    ...options
  });
}

function notFoundResponse(request, parsedUrl = null) {
  const headers = applyMiddlewareSecurityHeaders(
    new Headers({ 'Content-Type': 'text/plain; charset=utf-8' }),
    request,
    parsedUrl,
    { includeNoStore: true }
  );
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

function isEnvInjectedHtmlPath(pathname, decodedPath) {
  return ENV_INJECTED_HTML_PATH_SET.has(pathname) || isSearchRoute(pathname, decodedPath);
}

const ALLOWED_STEALTH_AUTH_PATHS = Object.freeze(new Set([
  '/api/auth/status',
  '/api/auth/login',
  '/api/auth/logout'
]));

function isAllowedApiPath(pathname, decodedPath, { stealthMode = false } = {}) {
  if (hasUnsafePathSequence(pathname, decodedPath)) {
    return false;
  }
  const matches = value => (
    (stealthMode
      ? ALLOWED_STEALTH_AUTH_PATHS.has(value)
      : (value === '/api/auth' || value.startsWith('/api/auth/'))) ||
    value === '/api/v1' ||
    value.startsWith('/api/v1/')
  );
  return matches(pathname) && matches(decodedPath);
}

function isAllowedRuntimePath(pathname, decodedPath) {
  if (hasUnsafePathSequence(pathname, decodedPath)) {
    return false;
  }
  if (ALLOWED_HTML_PATH_SET.has(pathname) || ALLOWED_STATIC_PATH_SET.has(pathname)) {
    return true;
  }
  if (isSearchRoute(pathname, decodedPath)) {
    return true;
  }
  if (decodedPath.endsWith('/')) {
    return false;
  }
  return ALLOWED_STATIC_PREFIXES.some(prefix => pathname.startsWith(prefix) && pathname.length > prefix.length);
}

export async function onRequest(context) {
  const { request, env = {}, next } = context;
  const stealthMode = isStealthMode(env);

  let parsedUrl = null;
  let pathname = null;
  let decodedPath = null;
  let stealthProtected = false;
  let verifiedSession = null;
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
      if (!isAllowedApiPath(pathname, apiDecoded, { stealthMode })) {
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

    stealthProtected = stealthMode && isStealthProtectedPath(pathname, decodedPath);
    if (stealthProtected) {
      verifiedSession = await verifyWebRequestSession(request, env);
      if (!verifiedSession.authenticated) {
        return notFoundResponse(request, parsedUrl);
      }
    }
  }

  const needsEnvInjection = pathname === null || isEnvInjectedHtmlPath(pathname, decodedPath);
  const isPureStaticHtml = pathname !== null && STATIC_HTML_PATH_SET.has(pathname);

  let nextRequest = request;
  if (request && pathname !== null && (needsEnvInjection || stealthProtected)) {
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
    const canonicalHash = verifiedSession
      ? verifiedSession.canonicalHash
      : await resolvePasswordHash({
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
    applyMiddlewareSecurityHeaders(headers, request, parsedUrl, {
      includeNoStore: !stealthProtected,
      contentSecurityPolicy: HTML_CSP
    });
    if (stealthProtected) {
      headers.set('Cache-Control', 'private, no-store');
    }
    return new Response(request?.method === 'HEAD' ? null : rendered, {
      headers,
      status: response.status,
      statusText: response.statusText
    });
  }

  const headers = new Headers(response.headers);
  const isErrorStatus = response.status >= 400;
  let includeNoStore = isErrorStatus;
  let contentSecurityPolicy = '';
  if (stealthProtected && !isErrorStatus) {
    headers.set('Cache-Control', 'private, no-store');
    includeNoStore = false;
  } else if (isPureStaticHtml && (response.status === 200 || response.status === 304)) {
    headers.set('Cache-Control', STATIC_HTML_CACHE_CONTROL);
  }
  if (isPureStaticHtml && (mediaType === 'text/html' || response.status === 304)) {
    contentSecurityPolicy = HTML_CSP;
  }
  applyMiddlewareSecurityHeaders(headers, request, parsedUrl, { includeNoStore, contentSecurityPolicy });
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
