// 零 node:* 依赖跨运行时 Web Fetch SSRF 重定向模块：兼容 Cloudflare Workers 与 Node 20+。
import { combineSignal, readResponseBytesWithLimit, readResponseTextWithLimit } from './http-utils.mjs';
import { isValidPublicUrl, stripUrlCredentialsAndHash } from './ssrf.mjs';

export const DEFAULT_WEB_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
export const DEFAULT_MAX_REDIRECTS = 5;
export const DEFAULT_MAX_TEXT_BYTES = 12 * 1024 * 1024;
export const REDIRECT_STATUSES = Object.freeze(new Set([301, 302, 303, 307, 308]));

function createHttpError(message, status, extra = null) {
  const err = new Error(message);
  if (status !== undefined) err.status = status;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  return err;
}

/**
 * 执行带逐跳 SSRF 校验与受控重定向的 Web Fetch。
 * - `clearTimeoutOnHeaders: true`（如 `/proxy/` 长流媒体）：单跳收头超时，收到响应头立即撤销定时器，避免误杀长流；
 * - `clearTimeoutOnHeaders: false`（如 `/api/v1` 文本抓取）：全链路整包超时，贯穿所有跳转与响应体读取，防慢速攻击。
 */
export async function fetchWithSsrfRedirects(initialUrl, {
  method = 'GET',
  headers,
  headersBuilder,
  timeout = 0,
  signal: outerSignal,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
  clearTimeoutOnHeaders = false,
  fetchImpl
} = {}) {
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  let currentUrl;
  try {
    currentUrl = stripUrlCredentialsAndHash(String(initialUrl || '')).href;
  } catch {
    throw createHttpError('无效的目标 URL', 400);
  }

  const wholeTimer = clearTimeoutOnHeaders ? null : combineSignal(timeout, outerSignal);
  let transferredCleanup = false;

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (!isValidPublicUrl(currentUrl)) {
        throw createHttpError('禁止访问私有或本地网络地址', 403, { ssrfBlocked: true });
      }

      const hopTimer = clearTimeoutOnHeaders ? combineSignal(timeout, outerSignal) : wholeTimer;
      let response;
      try {
        const reqHeaders = typeof headersBuilder === 'function'
          ? headersBuilder(currentUrl, hop)
          : headers;
        response = await fetchFn(currentUrl, {
          method,
          headers: reqHeaders,
          redirect: 'manual',
          signal: hopTimer.signal
        });
        if (clearTimeoutOnHeaders) {
          hopTimer.clearHeaderTimeout();
        }
      } catch (error) {
        if (clearTimeoutOnHeaders) {
          hopTimer.cleanup();
        }
        throw error;
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        if (!location) {
          transferredCleanup = true;
          return { response, finalUrl: currentUrl, signal: hopTimer.signal, cleanup: hopTimer.cleanup };
        }
        if (clearTimeoutOnHeaders) {
          hopTimer.cleanup();
        }
        await response.body?.cancel?.().catch(() => {});
        if (hop >= maxRedirects) {
          throw createHttpError('重定向次数过多', 502);
        }
        let nextUrl;
        try {
          nextUrl = stripUrlCredentialsAndHash(new URL(location, currentUrl)).href;
        } catch {
          throw createHttpError('无效的重定向地址', 502);
        }
        if (!isValidPublicUrl(nextUrl)) {
          throw createHttpError('禁止访问私有或本地网络地址', 403, { ssrfBlocked: true });
        }
        currentUrl = nextUrl;
        continue;
      }

      transferredCleanup = true;
      return { response, finalUrl: currentUrl, signal: hopTimer.signal, cleanup: hopTimer.cleanup };
    }
    throw createHttpError('重定向次数过多', 502);
  } finally {
    if (!transferredCleanup && wholeTimer) {
      wholeTimer.cleanup();
    }
  }
}

export async function fetchWebText(url, {
  timeout,
  accept = '*/*',
  referer,
  signal,
  maxBytes = DEFAULT_MAX_TEXT_BYTES,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
  userAgent = DEFAULT_WEB_USER_AGENT,
  fetchImpl
} = {}) {
  const { response, finalUrl, signal: activeSignal, cleanup } = await fetchWithSsrfRedirects(url, {
    method: 'GET',
    headersBuilder: () => ({
      'User-Agent': userAgent,
      Accept: accept,
      ...(referer ? { Referer: referer } : {})
    }),
    timeout,
    signal,
    maxRedirects,
    clearTimeoutOnHeaders: false,
    fetchImpl
  });

  try {
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw createHttpError(`HTTP ${response.status}`, response.status);
    }
    const body = await readResponseTextWithLimit(response, maxBytes, {
      message: '内容过大',
      status: 413,
      signal: activeSignal
    });
    return { body, url: finalUrl };
  } finally {
    cleanup();
  }
}

export async function fetchWebBinary(url, {
  timeout = 6000,
  accept = 'image/webp,image/jpeg,image/png,*/*',
  referer,
  signal,
  maxBytes = 2 * 1024 * 1024,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
  userAgent = DEFAULT_WEB_USER_AGENT,
  fetchImpl
} = {}) {
  const { response, finalUrl, signal: activeSignal, cleanup } = await fetchWithSsrfRedirects(url, {
    method: 'GET',
    headersBuilder: () => ({
      'User-Agent': userAgent,
      Accept: accept,
      ...(referer ? { Referer: referer } : {})
    }),
    timeout,
    signal,
    maxRedirects,
    clearTimeoutOnHeaders: false,
    fetchImpl
  });

  try {
    if (response.status !== 200) {
      await response.body?.cancel?.().catch(() => {});
      throw createHttpError(`HTTP ${response.status}`, response.status);
    }
    const bytes = await readResponseBytesWithLimit(response, maxBytes, {
      message: '内容过大',
      status: 413,
      signal: activeSignal
    });
    return {
      bytes,
      contentType: String(response.headers?.get?.('content-type') || ''),
      url: finalUrl,
      status: response.status
    };
  } finally {
    cleanup();
  }
}
