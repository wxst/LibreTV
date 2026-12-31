import { handleApi } from '../../../server-api/api.mjs';
import {
  buildApiCorsHeaders,
  isHttpsWebRequest,
  mergeCorsHeaders
} from '../../../server-api/http-utils.mjs';
import { applyBaselineSecurityHeaders } from '../../../server-api/proxy-headers.mjs';
import { fetchWebBinary, fetchWebText } from '../../../server-api/web-fetch.mjs';

export function onRequestOptions({ request, env = {} } = {}) {
  const headers = applyBaselineSecurityHeaders(
    new Headers(buildApiCorsHeaders(env.CORS_ORIGIN)),
    { isHttps: isHttpsWebRequest(request), includeNoStore: true }
  );
  return new Response(null, { status: 204, headers });
}

export async function onRequest({ request, env = {} }) {
  if (request.method === 'OPTIONS') {
    return onRequestOptions({ request, env });
  }
  const apiKey = typeof env.API_KEY === 'string' ? env.API_KEY : '';
  const response = await handleApi(request, { apiKey, fetchText: fetchWebText, fetchBinary: fetchWebBinary, signal: request.signal });
  const headers = new Headers(response.headers);
  mergeCorsHeaders(headers, buildApiCorsHeaders(env.CORS_ORIGIN));
  applyBaselineSecurityHeaders(headers, { isHttps: isHttpsWebRequest(request) });
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}
