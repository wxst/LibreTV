// 零依赖跨运行时 HTTP 辅助模块：不使用 node:* 内置模块，兼容 Node 20+ 与 Cloudflare Workers。

const ENCODER = new TextEncoder();
const NOOP = () => {};

function createTimeoutError() {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  }
  return Object.assign(new Error('TimeoutError'), { name: 'TimeoutError' });
}

/**
 * 组合超时与外部 AbortSignal，或组合两个 AbortSignal。
 * - `combineSignal(timeoutMs, outerSignal)`: 使用可显式取消的定时器（收头后可调用 clearHeaderTimeout 撤除收头超时，不误杀长连接流）。
 * - `combineSignal(signalA, signalB)`: 合并两个 AbortSignal，任一中止即中止返回信号。
 */
export function combineSignal(timeoutOrSignal, outerSignal) {
  if (typeof timeoutOrSignal === 'number') {
    const timeoutMs = timeoutOrSignal > 0 && Number.isFinite(timeoutOrSignal) ? timeoutOrSignal : 0;
    if (!timeoutMs) {
      return { signal: outerSignal || undefined, clearHeaderTimeout: NOOP, cleanup: NOOP };
    }
    const controller = new AbortController();
    let timer = null;

    const clearHeaderTimeout = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const onOuterAbort = () => {
      clearHeaderTimeout();
      controller.abort(outerSignal.reason);
    };

    if (outerSignal?.aborted) {
      controller.abort(outerSignal.reason);
      return { signal: controller.signal, clearHeaderTimeout: NOOP, cleanup: NOOP };
    }

    timer = setTimeout(() => {
      timer = null;
      controller.abort(createTimeoutError());
    }, timeoutMs);
    timer.unref?.();

    if (outerSignal) {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }

    const cleanup = () => {
      clearHeaderTimeout();
      if (outerSignal) {
        outerSignal.removeEventListener('abort', onOuterAbort);
      }
    };

    return { signal: controller.signal, clearHeaderTimeout, cleanup };
  }

  const first = timeoutOrSignal || null;
  const second = outerSignal || null;
  if (!first) return { signal: second || undefined, clearHeaderTimeout: NOOP, cleanup: NOOP };
  if (!second) return { signal: first, clearHeaderTimeout: NOOP, cleanup: NOOP };

  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([first, second]), clearHeaderTimeout: NOOP, cleanup: NOOP };
  }

  const controller = new AbortController();
  const onFirst = () => controller.abort(first.reason);
  const onSecond = () => controller.abort(second.reason);
  if (first.aborted) onFirst();
  else if (second.aborted) onSecond();
  else {
    first.addEventListener('abort', onFirst, { once: true });
    second.addEventListener('abort', onSecond, { once: true });
  }
  return {
    signal: controller.signal,
    clearHeaderTimeout: NOOP,
    cleanup: () => {
      first.removeEventListener('abort', onFirst);
      second.removeEventListener('abort', onSecond);
    }
  };
}

export function parseCsvList(raw, fallback = '') {
  return String(raw ?? fallback)
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
}

export function appendVaryValue(existing, token) {
  const value = String(token || '').trim();
  const raw = Array.isArray(existing) ? existing.join(', ') : String(existing || '');
  const parts = raw.split(',').map(part => part.trim()).filter(Boolean);
  if (!value) return parts.join(', ');
  if (!parts.some(part => part.toLowerCase() === value.toLowerCase())) {
    parts.push(value);
  }
  return parts.join(', ');
}

export function buildApiCorsHeaders(rawCorsOrigin = '') {
  const origin = String(rawCorsOrigin ?? '').trim() || '*';
  const headers = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key'
  };
  if (origin !== '*') {
    headers.Vary = 'Origin';
  }
  return headers;
}

export function buildProxyCorsHeaders(rawCorsOrigin = '', { preflight = false } = {}) {
  const origin = String(rawCorsOrigin ?? '').trim();
  if (!origin) return {};
  const headers = {
    'Access-Control-Allow-Origin': origin
  };
  if (preflight) {
    headers['Access-Control-Allow-Methods'] = 'GET, HEAD, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Range, Content-Type';
  }
  if (origin !== '*') {
    headers.Vary = 'Origin';
  }
  return headers;
}

/**
 * 将 CORS 头合并到 Web Headers、Node ServerResponse 或普通键值对象，
 * 自动使用 appendVaryValue 去重合并 Vary，并对普通对象返回浅拷贝避免原地污染。
 */
export function mergeCorsHeaders(target = {}, corsHeaders = {}) {
  const entries = Object.entries(corsHeaders || {});
  if (entries.length === 0) {
    return target;
  }
  if (typeof target?.set === 'function' && typeof target?.get === 'function') {
    for (const [key, value] of entries) {
      if (key.toLowerCase() === 'vary') {
        target.set('Vary', appendVaryValue(target.get('Vary'), value));
      } else {
        target.set(key, value);
      }
    }
    return target;
  }
  if (typeof target?.setHeader === 'function') {
    for (const [key, value] of entries) {
      if (key.toLowerCase() === 'vary') {
        target.setHeader('Vary', appendVaryValue(target.getHeader?.('Vary'), value));
      } else {
        target.setHeader(key, value);
      }
    }
    return target;
  }
  const out = { ...(target && typeof target === 'object' ? target : {}) };
  for (const [key, value] of entries) {
    const lower = key.toLowerCase();
    const existingKey = Object.keys(out).find(k => k.toLowerCase() === lower);
    if (lower === 'vary') {
      const targetKey = existingKey || 'Vary';
      out[targetKey] = appendVaryValue(out[targetKey], value);
    } else {
      if (existingKey && existingKey !== key) {
        delete out[existingKey];
      }
      out[key] = value;
    }
  }
  return out;
}

export function applyProxyCorsHeaders(target = {}, rawCorsOrigin = '', { preflight = false } = {}) {
  const cors = rawCorsOrigin && typeof rawCorsOrigin === 'object'
    ? rawCorsOrigin
    : buildProxyCorsHeaders(rawCorsOrigin, { preflight });
  return mergeCorsHeaders(target, cors);
}

/**
 * 退出登录 CSRF 防护：
 * - 浏览器跨站请求（Sec-Fetch-Site 为 cross-site / same-site，或 Origin 与当前站源不一致/为 null）一律拒绝 (403)；
 * - 同源浏览器请求（Sec-Fetch-Site: same-origin 且 Origin 匹配）与不带 Origin / Sec-Fetch-Site 的非浏览器直连（如 curl）放行。
 */
export function isAllowedLogoutOrigin({ origin = '', secFetchSite = '', expectedOrigin = '' } = {}) {
  const site = String(secFetchSite || '').trim().toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') {
    return false;
  }
  const rawOrigin = String(origin || '').trim();
  if (!rawOrigin) {
    return true;
  }
  if (rawOrigin.toLowerCase() === 'null' || !expectedOrigin) {
    return false;
  }
  try {
    return new URL(rawOrigin).origin === new URL(expectedOrigin).origin;
  } catch {
    return false;
  }
}

export function isHttpsWebRequest(request, parsedUrl = null) {
  if (!request) return false;
  let isHttpsUrl = false;
  try {
    const url = parsedUrl || new URL(request.url);
    isHttpsUrl = url.protocol === 'https:';
  } catch {}
  const forwardedProto = (request.headers?.get('X-Forwarded-Proto') || '').split(',').at(-1).trim().toLowerCase();
  return isHttpsUrl || forwardedProto === 'https';
}

export async function readBodyTextWithLimit(messageLike, maxBytes, { message = '内容过大', status, signal } = {}) {
  const makeError = () => {
    const err = new Error(message);
    if (status !== undefined) err.status = status;
    return err;
  };
  const makeAbortError = () => {
    if (signal?.reason instanceof Error) return signal.reason;
    return createTimeoutError();
  };

  if (signal?.aborted) {
    await messageLike.body?.cancel?.(message).catch(() => {});
    throw makeAbortError();
  }

  const rawLength = messageLike.headers?.get?.('content-length');
  if (rawLength !== null && rawLength !== undefined && String(rawLength).trim() !== '') {
    const declaredLength = Number(rawLength);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await messageLike.body?.cancel?.(message).catch(() => {});
      throw makeError();
    }
  }

  if (!messageLike.body || typeof messageLike.body.getReader !== 'function') {
    const text = await messageLike.text();
    if (signal?.aborted) throw makeAbortError();
    if (ENCODER.encode(text).byteLength > maxBytes) {
      throw makeError();
    }
    return text;
  }

  const reader = messageLike.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let total = 0;
  let text = '';
  let onAbort = null;
  const abortPromise = signal
    ? new Promise((_, reject) => {
        onAbort = () => {
          reject(makeAbortError());
          reader.cancel(message).catch(() => {});
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      })
    : null;
  // 避免未捕获的 rejection（例如读完后外层才 abort）
  abortPromise?.catch(() => {});

  try {
    while (true) {
      const readPromise = reader.read();
      if (abortPromise) readPromise.catch(() => {});
      const { done, value } = abortPromise
        ? await Promise.race([readPromise, abortPromise])
        : await readPromise;
      if (signal?.aborted) {
        throw makeAbortError();
      }
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel(message).catch(() => {});
        throw makeError();
      }
      text += decoder.decode(value, { stream: true });
    }
    if (signal?.aborted) {
      throw makeAbortError();
    }
    text += decoder.decode();
    return text;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    reader.releaseLock();
  }
}

export const readResponseTextWithLimit = readBodyTextWithLimit;

export async function readResponseBytesWithLimit(messageLike, maxBytes, { message = '内容过大', status, signal } = {}) {
  const makeError = () => {
    const err = new Error(message);
    err.code = 'too_large';
    if (status !== undefined) err.status = status;
    return err;
  };
  const makeAbortError = () => {
    if (signal?.reason instanceof Error) return signal.reason;
    return createTimeoutError();
  };

  if (signal?.aborted) {
    await messageLike.body?.cancel?.(message).catch(() => {});
    throw makeAbortError();
  }

  const rawLength = messageLike.headers?.get?.('content-length');
  if (rawLength !== null && rawLength !== undefined && String(rawLength).trim() !== '') {
    const declaredLength = Number(rawLength);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await messageLike.body?.cancel?.(message).catch(() => {});
      throw makeError();
    }
  }

  if (!messageLike.body || typeof messageLike.body.getReader !== 'function') {
    const buf = new Uint8Array(await messageLike.arrayBuffer());
    if (signal?.aborted) throw makeAbortError();
    if (buf.byteLength > maxBytes) throw makeError();
    return buf;
  }

  const reader = messageLike.body.getReader();
  const chunks = [];
  let total = 0;
  let onAbort = null;
  const abortPromise = signal
    ? new Promise((_, reject) => {
        onAbort = () => {
          reject(makeAbortError());
          reader.cancel(message).catch(() => {});
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      })
    : null;
  abortPromise?.catch(() => {});

  try {
    while (true) {
      const readPromise = reader.read();
      if (abortPromise) readPromise.catch(() => {});
      const { done, value } = abortPromise
        ? await Promise.race([readPromise, abortPromise])
        : await readPromise;
      if (signal?.aborted) throw makeAbortError();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel(message).catch(() => {});
        throw makeError();
      }
      chunks.push(chunk);
    }
    if (signal?.aborted) throw makeAbortError();
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    reader.releaseLock();
  }
}

export function buildByteLimitedCache({ maxEntries, maxBytes, ttlMs }) {
  const entries = new Map();
  let totalBytes = 0;

  const remove = key => {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    totalBytes = Math.max(0, totalBytes - entry.bytes);
  };

  const pruneExpired = now => {
    for (const [key, entry] of entries) {
      if (entry.expires <= now) remove(key);
    }
  };

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      if (entry.expires <= Date.now()) {
        remove(key);
        return null;
      }
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key, value, bytes, entryTtlMs = ttlMs) {
      if (!Number.isFinite(bytes) || bytes < 0 || bytes > maxBytes) return;
      const now = Date.now();
      pruneExpired(now);
      remove(key);
      while (entries.size >= maxEntries || (entries.size > 0 && totalBytes + bytes > maxBytes)) {
        remove(entries.keys().next().value);
      }
      if (totalBytes + bytes > maxBytes) return;
      entries.set(key, { value, bytes, expires: now + entryTtlMs });
      totalBytes += bytes;
    },
    find(predicate) {
      const now = Date.now();
      for (const [key, entry] of entries) {
        if (entry.expires <= now) {
          remove(key);
          continue;
        }
        const matched = predicate(entry.value, key);
        if (matched) return matched;
      }
      return null;
    },
    clear() {
      entries.clear();
      totalBytes = 0;
    }
  };
}
