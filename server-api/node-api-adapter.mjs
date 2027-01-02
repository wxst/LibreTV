// Node HTTP `/api/v1` 适配器与 HTTP CONNECT 拒绝器：供 server.mjs 与 server-api/standalone.mjs 共用。
import { handleApi } from './api.mjs';
import { buildApiCorsHeaders, mergeCorsHeaders } from './http-utils.mjs';
import { isNullBodyStatus } from './proxy-headers.mjs';
import { isStealthApiHidden } from './runtime-policy.mjs';

export const FORBIDDEN_FETCH_METHODS = Object.freeze(new Set(['CONNECT', 'TRACE', 'TRACK']));
const VALID_HTTP_METHOD_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const NON_LATIN1_OR_CTL_RE = /[^\x00-\xff]|[\r\n\x00]/;

function buildAuthRequestHeaders(rawHeaders = {}) {
  const rawAuth = Array.isArray(rawHeaders.authorization)
    ? rawHeaders.authorization.join(', ')
    : String(rawHeaders.authorization || '');
  const rawApiKey = Array.isArray(rawHeaders['x-api-key'])
    ? rawHeaders['x-api-key'].join(', ')
    : String(rawHeaders['x-api-key'] || '');
  if (NON_LATIN1_OR_CTL_RE.test(rawAuth) || NON_LATIN1_OR_CTL_RE.test(rawApiKey)) {
    return new Headers();
  }
  const headers = new Headers();
  try {
    if (rawAuth) headers.set('authorization', rawAuth);
    if (rawApiKey) headers.set('x-api-key', rawApiKey);
  } catch {
    return new Headers();
  }
  return headers;
}

export function buildConnectRejectionResponse({
  allow = 'GET',
  message = 'API 只读，只接受 GET'
} = {}) {
  const body = JSON.stringify({ error: { code: 'method_not_allowed', message } });
  return (
    'HTTP/1.1 405 Method Not Allowed\r\n' +
    `Allow: ${allow}\r\n` +
    'Cache-Control: no-store\r\n' +
    'X-Content-Type-Options: nosniff\r\n' +
    'Content-Type: application/json; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    'Connection: close\r\n\r\n' +
    body
  );
}

export function attachConnectRejector(server, options = {}) {
  const payload = buildConnectRejectionResponse(options);
  server.on('connect', (_req, socket) => {
    socket.on('error', () => {});
    if (!socket.destroyed) {
      socket.end(payload);
    }
  });
}

export function sendNodeResponse(req, res, statusCode, body = null, headers = {}) {
  if (res.writableEnded || res.destroyed) return;
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) res.setHeader(key, value);
  }
  if (isNullBodyStatus(statusCode)) {
    res.removeHeader('Content-Length');
    res.statusCode = statusCode;
    res.end();
    return;
  }
  const buffer = body === null || body === undefined
    ? Buffer.alloc(0)
    : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
  if (!res.hasHeader('Content-Length')) {
    res.setHeader('Content-Length', String(buffer.length));
  }
  res.statusCode = statusCode;
  if (String(req.method || '').toUpperCase() === 'HEAD') {
    res.end();
  } else {
    res.end(buffer);
  }
}

function parseNodeTargetUrl(targetUrlOrPath) {
  if (targetUrlOrPath instanceof URL) return targetUrlOrPath;
  const raw = String(targetUrlOrPath || '');
  if (!raw.startsWith('/') || raw.startsWith('//')) return null;
  const hashIndex = raw.indexOf('#');
  const withoutHash = hashIndex === -1 ? raw : raw.slice(0, hashIndex);
  try {
    return new URL(withoutHash, 'http://localhost');
  } catch {
    return null;
  }
}

export function createNodeApiV1Handler({
  apiKey = '',
  getApiKey,
  fetchText,
  fetchBinary,
  apiHandler = handleApi,
  corsOrigin = '',
  maxConcurrent = 64,
  stealthMode = false,
  methodNotAllowedMessage = 'API 只读，只接受 GET',
  busyMessage = '服务繁忙，请稍后重试',
  onStealthHidden
} = {}) {
  const corsHeaders = buildApiCorsHeaders(corsOrigin);
  let active = 0;

  return async function handleNodeApiV1(req, res, targetUrlOrPath = req.url) {
    const configuredApiKey = typeof getApiKey === 'function'
      ? String(getApiKey() || '').trim()
      : String(apiKey || '').trim();

    if (isStealthApiHidden(stealthMode, configuredApiKey)) {
      if (typeof onStealthHidden === 'function') {
        onStealthHidden(req, res);
      } else {
        sendNodeResponse(req, res, 404, 'Not Found', {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
      }
      return;
    }

    const reqUrl = parseNodeTargetUrl(targetUrlOrPath);
    if (!reqUrl) {
      sendNodeResponse(req, res, 400, 'Bad Request', {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return;
    }

    const method = String(req.method || '').toUpperCase();
    if (method === 'OPTIONS') {
      sendNodeResponse(req, res, 204, null, {
        ...corsHeaders,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return;
    }

    const sendMethodNotAllowed = () => {
      sendNodeResponse(req, res, 405, JSON.stringify({
        error: { code: 'method_not_allowed', message: methodNotAllowedMessage }
      }), {
        ...corsHeaders,
        Allow: 'GET',
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
    };

    if (!method || FORBIDDEN_FETCH_METHODS.has(method) || !VALID_HTTP_METHOD_RE.test(method)) {
      sendMethodNotAllowed();
      return;
    }

    if (active >= maxConcurrent) {
      sendNodeResponse(req, res, 503, JSON.stringify({
        error: { code: 'busy', message: busyMessage }
      }), {
        ...corsHeaders,
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return;
    }

    active++;
    const controller = new AbortController();
    const onAborted = () => controller.abort();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    req.once('aborted', onAborted);
    res.once('close', onClose);

    try {
      const requestHeaders = buildAuthRequestHeaders(req.headers);
      let webRequest;
      try {
        webRequest = new Request(reqUrl, {
          method,
          headers: requestHeaders,
          signal: controller.signal
        });
      } catch {
        sendMethodNotAllowed();
        return;
      }

      const response = await apiHandler(webRequest, {
        apiKey: configuredApiKey,
        fetchText,
        fetchBinary,
        signal: controller.signal,
        stealthMode
      });

      if (res.writableEnded || res.destroyed) return;
      const mergedHeaders = new Headers(response.headers);
      mergedHeaders.set('X-Content-Type-Options', 'nosniff');
      mergeCorsHeaders(mergedHeaders, corsHeaders);
      const body = isNullBodyStatus(response.status)
        ? null
        : Buffer.from(await response.arrayBuffer());
      sendNodeResponse(req, res, response.status, body, Object.fromEntries(mergedHeaders.entries()));
    } finally {
      req.removeListener('aborted', onAborted);
      res.removeListener('close', onClose);
      active--;
    }
  };
}
