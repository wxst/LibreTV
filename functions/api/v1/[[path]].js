import { handleApi } from '../../../server-api/api.mjs';
import {
  buildApiCorsHeaders,
  isHttpsWebRequest,
  mergeCorsHeaders
} from '../../../server-api/http-utils.mjs';
import { applyBaselineSecurityHeaders } from '../../../server-api/proxy-headers.mjs';
import { isStealthApiHidden, isStealthMode } from '../../../server-api/runtime-policy.mjs';
import { fetchWebBinary, fetchWebText } from '../../../server-api/web-fetch.mjs';

function resolveApiConfig(env = {}) {
  const apiKey = typeof env.API_KEY === 'string' ? env.API_KEY.trim() : '';
  const stealthMode = isStealthMode(env);
  return { apiKey, stealthMode, hidden: isStealthApiHidden(stealthMode, apiKey) };
}

function stealthHiddenResponse(request) {
  const headers = applyBaselineSecurityHeaders(
    new Headers({ 'Content-Type': 'text/plain; charset=utf-8' }),
    { isHttps: isHttpsWebRequest(request), includeNoStore: true }
  );
  return new Response(request?.method === 'HEAD' ? null : 'Not Found', { status: 404, headers });
}

export function onRequestOptions({ request, env = {} } = {}) {
  if (resolveApiConfig(env).hidden) {
    return stealthHiddenResponse(request);
  }
  const headers = applyBaselineSecurityHeaders(
    new Headers(buildApiCorsHeaders(env.CORS_ORIGIN)),
    { isHttps: isHttpsWebRequest(request), includeNoStore: true }
  );
  return new Response(null, { status: 204, headers });
}

export async function onRequest({ request, env = {} }) {
  const { apiKey, stealthMode, hidden } = resolveApiConfig(env);
  if (hidden) {
    return stealthHiddenResponse(request);
  }
  if (request.method === 'OPTIONS') {
    return onRequestOptions({ request, env });
  }
  const response = await handleApi(request, {
    apiKey,
    fetchText: fetchWebText,
    fetchBinary: fetchWebBinary,
    signal: request.signal,
    stealthMode
  });
  const headers = new Headers(response.headers);
  mergeCorsHeaders(headers, buildApiCorsHeaders(env.CORS_ORIGIN));
  applyBaselineSecurityHeaders(headers, { isHttps: isHttpsWebRequest(request) });
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}
