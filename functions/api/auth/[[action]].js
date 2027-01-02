import {
  SESSION_TTL_MS,
  buildClearCookieHeader,
  buildSetCookieHeader,
  resolvePasswordHash,
  sha256Hex,
  createSessionToken,
  verifyPasswordInput
} from '../../../server-api/auth.mjs';
import {
  isAllowedLogoutOrigin,
  isHttpsWebRequest,
  isJsonContentType,
  readBodyTextWithLimit
} from '../../../server-api/http-utils.mjs';
import { applyBaselineSecurityHeaders } from '../../../server-api/proxy-headers.mjs';
import {
  createRateLimiter,
  pruneWindow
} from '../../../server-api/rate-limit.mjs';
import {
  isStealthMode,
  shouldEmitLogoutClearCookie,
  stealthErrorText,
  verifyWebRequestSession
} from '../../../server-api/runtime-policy.mjs';

const MAX_LOGIN_BODY_BYTES = 4096;
const LOGIN_LIMIT_MAX_FAILS = 15;
const LOGIN_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_LIMITER_BUCKETS = 4096;

const loginFailureLimiter = createRateLimiter({
  windowMs: LOGIN_LIMIT_WINDOW_MS,
  max: LOGIN_LIMIT_MAX_FAILS,
  maxEntries: MAX_LIMITER_BUCKETS
});

function getClientIp(request) {
  return (request.headers.get('CF-Connecting-IP') || '').trim() || 'unknown';
}

async function readKvFailures(kv, kvKey, now) {
  if (!kv) return [];
  try {
    const raw = await kv.get(kvKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return pruneWindow(parsed?.timestamps, LOGIN_LIMIT_WINDOW_MS, now);
  } catch {
    return [];
  }
}

async function checkLoginLimit(clientIp, kv, kvKey, now) {
  const mem = loginFailureLimiter.check(clientIp, now);
  if (mem.blocked) {
    return mem;
  }
  const kvFresh = await readKvFailures(kv, kvKey, now);
  if (kvFresh.length >= LOGIN_LIMIT_MAX_FAILS) {
    return loginFailureLimiter.sync(clientIp, kvFresh.slice(-LOGIN_LIMIT_MAX_FAILS), now);
  }
  const merged = kvFresh.length > mem.timestamps.length ? kvFresh : mem.timestamps;
  return { blocked: false, retryAfter: 0, timestamps: merged };
}

function recordLoginFailure(clientIp, kv, kvKey, existingTimestamps, now, schedule) {
  const { timestamps } = loginFailureLimiter.record(clientIp, now, {
    seedTimestamps: existingTimestamps,
    cap: true
  });
  if (kv) {
    const ttl = Math.ceil(LOGIN_LIMIT_WINDOW_MS / 1000);
    schedule(kv.put(kvKey, JSON.stringify({ timestamps }), { expirationTtl: ttl }));
  }
}

function clearLoginFailures(clientIp, kv, kvKey, schedule) {
  loginFailureLimiter.reset(clientIp);
  if (kv) {
    schedule(kv.delete(kvKey));
  }
}

function jsonResponse(payload, status = 200, extraHeaders = {}, { head = false, secure = false } = {}) {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders
  });
  applyBaselineSecurityHeaders(headers, {
    isHttps: secure,
    includeNoStore: true
  });
  return new Response(head ? null : JSON.stringify(payload), { status, headers });
}

function getAction(params, pathname) {
  if (Array.isArray(params?.action)) {
    return params.action.join('/');
  }
  if (typeof params?.action === 'string' && params.action) {
    return params.action;
  }
  return pathname.replace(/^\/api\/auth\/?/, '');
}

export async function onRequest(context) {
  const { request, env = {}, params, waitUntil } = context;
  const schedule = typeof waitUntil === 'function'
    ? promise => {
        try {
          waitUntil(Promise.resolve(promise).catch(() => {}));
        } catch {}
      }
    : promise => {
        Promise.resolve(promise).catch(() => {});
      };
  const url = new URL(request.url);
  const action = getAction(params, url.pathname);
  const secure = isHttpsWebRequest(request, url);
  const sessionSecret = typeof env.SESSION_SECRET === 'string' ? env.SESSION_SECRET.trim() : '';
  const stealthMode = isStealthMode(env);
  const errorText = (defaultMessage, neutralMessage) => stealthErrorText(stealthMode, defaultMessage, neutralMessage);

  if (action === 'status') {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, { Allow: 'GET, HEAD' }, { secure });
    }
    const { configured, authenticated } = await verifyWebRequestSession(request, env);
    const payload = stealthMode && authenticated
      ? { configured, authenticated, stealth: true }
      : { configured, authenticated };
    return jsonResponse(payload, 200, {}, { head: request.method === 'HEAD', secure });
  }

  if (action === 'login') {
    if (request.method !== 'POST') {
      return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, { Allow: 'POST' }, { secure });
    }
    const canonicalHash = await resolvePasswordHash({
      password: env.PASSWORD || '',
      passwordHash: env.PASSWORD_HASH || ''
    });
    if (!canonicalHash) {
      return jsonResponse({ ok: false, error: errorText('未配置访问密码', 'Service Unavailable') }, 503, {}, { secure });
    }

    if (!isJsonContentType(request.headers.get('Content-Type'))) {
      return jsonResponse({ ok: false, error: errorText('Content-Type 必须为 application/json', 'Unsupported Media Type') }, 415, {}, { secure });
    }

    const clientIp = getClientIp(request);
    const kv = env.AUTH_RATE_LIMIT_KV || null;
    const kvKey = kv ? `auth_fail:${await sha256Hex(clientIp)}` : '';
    const now = Date.now();
    const limitState = await checkLoginLimit(clientIp, kv, kvKey, now);
    if (limitState.blocked) {
      return jsonResponse({ ok: false, error: errorText('尝试次数过多，请稍后再试', 'Too Many Requests') }, 429, {
        'Retry-After': String(limitState.retryAfter)
      }, { secure });
    }

    let body;
    try {
      const rawText = await readBodyTextWithLimit(request, MAX_LOGIN_BODY_BYTES, {
        message: errorText('请求体过大', 'Payload Too Large'),
        status: 413
      });
      const trimmedText = rawText.trim();
      if (!trimmedText) {
        return jsonResponse({ ok: false, error: errorText('无效的 JSON 请求', 'Bad Request') }, 400, {}, { secure });
      }
      body = JSON.parse(trimmedText);
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return jsonResponse({ ok: false, error: errorText('无效的 JSON 请求', 'Bad Request') }, 400, {}, { secure });
      }
    } catch (error) {
      if (error?.status === 413) {
        return jsonResponse({ ok: false, error: errorText('请求体过大', 'Payload Too Large') }, 413, {}, { secure });
      }
      return jsonResponse({ ok: false, error: errorText('无效的 JSON 请求', 'Bad Request') }, 400, {}, { secure });
    }

    // 校验密码前再次检查滑窗限制，缩小并发竞态窗口。
    const recheck = await checkLoginLimit(clientIp, kv, kvKey, Date.now());
    if (recheck.blocked) {
      return jsonResponse({ ok: false, error: errorText('尝试次数过多，请稍后再试', 'Too Many Requests') }, 429, {
        'Retry-After': String(recheck.retryAfter)
      }, { secure });
    }

    const password = typeof body?.password === 'string' ? body.password : '';
    const hash = typeof body?.hash === 'string' ? body.hash : '';
    const valid = await verifyPasswordInput({ password, hash }, canonicalHash);
    if (!valid) {
      recordLoginFailure(clientIp, kv, kvKey, recheck.timestamps, Date.now(), schedule);
      return jsonResponse({ ok: false, error: errorText('密码错误', 'Unauthorized') }, 401, {}, { secure });
    }

    clearLoginFailures(clientIp, kv, kvKey, schedule);
    const token = await createSessionToken(canonicalHash, Date.now(), SESSION_TTL_MS, sessionSecret);
    const maxAgeSeconds = Math.floor(SESSION_TTL_MS / 1000);
    return jsonResponse({ ok: true }, 200, {
      'Set-Cookie': buildSetCookieHeader(token, { secure, maxAgeSeconds })
    }, { secure });
  }

  if (action === 'logout') {
    if (request.method !== 'POST') {
      return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, { Allow: 'POST' }, { secure });
    }
    const expectedOrigin = secure && url.protocol === 'http:' ? `https://${url.host}` : url.origin;
    if (!isAllowedLogoutOrigin({
      origin: request.headers.get('Origin') || '',
      secFetchSite: request.headers.get('Sec-Fetch-Site') || '',
      expectedOrigin
    })) {
      return jsonResponse({ ok: false, error: errorText('拒绝跨站退出登录请求', 'Forbidden') }, 403, {}, { secure });
    }
    const extraHeaders = {};
    if (shouldEmitLogoutClearCookie({ stealthMode, cookieHeader: request.headers.get('Cookie') || '' })) {
      extraHeaders['Set-Cookie'] = buildClearCookieHeader({ secure });
    }
    return jsonResponse({ ok: true }, 200, extraHeaders, { secure });
  }

  const notFoundHeaders = applyBaselineSecurityHeaders(
    new Headers({ 'Content-Type': 'text/plain; charset=utf-8' }),
    { isHttps: secure, includeNoStore: true }
  );
  return new Response(request.method === 'HEAD' ? null : 'Not Found', { status: 404, headers: notFoundHeaders });
}
