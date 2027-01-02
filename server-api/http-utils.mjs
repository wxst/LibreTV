// 零依赖跨运行时 HTTP 辅助模块：不使用 node:* 内置模块，兼容 Node 20+ 与 Cloudflare Workers。

const ENCODER = new TextEncoder();
const NOOP = () => {};
const SENSITIVE_QUERY_PARAM_RE = /^(?:x[-_]?)?(?:api[-_]?key|key|token|access[-_]?token|auth|authorization|secret|password|passwd|sig|signature)$/i;

export function createTimeoutError() {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  }
  return Object.assign(new Error('TimeoutError'), { name: 'TimeoutError' });
}

export function waitRetryBackoff(signal, minMs = 150, maxMs = 300) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  const span = Math.max(0, maxMs - minMs);
  const delayMs = minMs + Math.floor(Math.random() * (span + 1));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    // 绝不对退避定时器解除事件循环引用：await 挂起期间需保持事件循环活跃（Node 22 退避红线）
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function isJsonContentType(rawHeader) {
  const mediaType = String(rawHeader || '').split(';')[0].trim().toLowerCase();
  return mediaType === 'application/json' || /^application\/[a-z0-9.+-]+\+json$/.test(mediaType);
}

export function isValidProbeRange(rawRange, maxBytes = 2 * 1024 * 1024) {
  const match = /^bytes=0-(\d+)$/.exec(String(rawRange || ''));
  if (!match) return false;
  const end = Number(match[1]);
  return Number.isSafeInteger(end) && end >= 0 && end < maxBytes;
}

export function sanitizeUrlForLog(rawUrl) {
  try {
    const parsed = rawUrl instanceof URL ? new URL(rawUrl.href) : new URL(String(rawUrl));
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

export function createAbortError(signal) {
  if (signal?.reason !== undefined) return signal.reason;
  if (typeof DOMException === 'function') {
    return new DOMException('Aborted', 'AbortError');
  }
  return Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

export function cleanText(value) {
  return String(value || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildQueryPath(path, params) {
  return `/api/v1${path}?${new URLSearchParams(
    Object.entries(params).filter(([, value]) => value !== null && value !== undefined && value !== '')
  )}`;
}

/**
 * 共享引用计数 in-flight 请求合并器（零 node:* 依赖，按 scope / fetcher 实例隔离）。
 * - 同一 scope + key 并发请求共用一次底层执行与共享 AbortController；
 * - 单个等待者取消只释放自身计数，不影响其他并发调用方；
 * - 所有等待者全部取消后自动中止共享 AbortController 并清理条目；
 * - 若传入的 signal 在进入前已中止，立即拒绝且不触发底层 factory。
 */
export function createInFlightCoalescer() {
  const DEFAULT_SCOPE = {};
  let root = new WeakMap();

  const normalizeScopeKey = part =>
    ((typeof part === 'object' && part !== null) || typeof part === 'function') ? part : DEFAULT_SCOPE;

  const getMap = scope => {
    if (Array.isArray(scope) && scope.length > 0) {
      let node = root;
      for (let i = 0; i < scope.length; i++) {
        const key = normalizeScopeKey(scope[i]);
        const isLast = i === scope.length - 1;
        let next = node.get(key);
        if (!next) {
          next = isLast ? new Map() : new WeakMap();
          node.set(key, next);
        }
        node = next;
      }
      return node;
    }
    const key = normalizeScopeKey(scope);
    let map = root.get(key);
    if (!map) {
      map = new Map();
      root.set(key, map);
    }
    return map;
  };

  return {
    run(scope, key, factory, signal) {
      if (signal?.aborted) {
        return Promise.reject(createAbortError(signal));
      }
      const inFlight = getMap(scope);
      let entry = inFlight.get(key);
      if (!entry) {
        const controller = new AbortController();
        entry = { controller, waiters: 0, settled: false, promise: null };
        let rawPromise;
        try {
          rawPromise = Promise.resolve(factory(controller.signal));
        } catch (err) {
          rawPromise = Promise.reject(err);
        }
        entry.promise = rawPromise.finally(() => {
          entry.settled = true;
          if (inFlight.get(key) === entry) inFlight.delete(key);
        });
        // 若所有等待者提前取消，仍需吞掉共享 Promise 随后可能触发的 rejection，避免 unhandledRejection
        entry.promise.catch(() => {});
        inFlight.set(key, entry);
      }

      entry.waiters++;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        entry.waiters--;
        if (entry.waiters <= 0 && !entry.settled) {
          entry.controller.abort();
          if (inFlight.get(key) === entry) inFlight.delete(key);
        }
      };

      if (!signal) {
        return entry.promise.finally(release);
      }
      if (signal.aborted) {
        release();
        return Promise.reject(createAbortError(signal));
      }
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          release();
          reject(createAbortError(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.promise.then(
          value => {
            signal.removeEventListener('abort', onAbort);
            release();
            resolve(value);
          },
          err => {
            signal.removeEventListener('abort', onAbort);
            release();
            reject(err);
          }
        );
      });
    },
    clear() {
      root = new WeakMap();
    }
  };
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

async function readMessageStreamWithLimit(
  messageLike,
  maxBytes,
  { message = '内容过大', status, signal, errorCode, readFallback, onChunk, finalize }
) {
  const makeError = () => {
    const err = new Error(message);
    if (errorCode !== undefined) err.code = errorCode;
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
    return readFallback({ makeError, makeAbortError });
  }

  const reader = messageLike.body.getReader();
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
      const chunk = value instanceof Uint8Array
        ? value
        : (ArrayBuffer.isView(value)
            ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
            : new Uint8Array(value));
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel(message).catch(() => {});
        throw makeError();
      }
      onChunk(chunk);
    }
    if (signal?.aborted) {
      throw makeAbortError();
    }
    return finalize(total);
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    reader.releaseLock();
  }
}

export async function readBodyTextWithLimit(messageLike, maxBytes, { message = '内容过大', status, signal } = {}) {
  const decoder = new TextDecoder('utf-8');
  let text = '';
  return readMessageStreamWithLimit(messageLike, maxBytes, {
    message,
    status,
    signal,
    async readFallback({ makeError, makeAbortError }) {
      const bodyText = await messageLike.text();
      if (signal?.aborted) throw makeAbortError();
      if (ENCODER.encode(bodyText).byteLength > maxBytes) {
        throw makeError();
      }
      return bodyText;
    },
    onChunk(chunk) {
      text += decoder.decode(chunk, { stream: true });
    },
    finalize() {
      text += decoder.decode();
      return text;
    }
  });
}

export const readResponseTextWithLimit = readBodyTextWithLimit;

export async function readResponseBytesWithLimit(messageLike, maxBytes, { message = '内容过大', status, signal } = {}) {
  const chunks = [];
  return readMessageStreamWithLimit(messageLike, maxBytes, {
    message,
    status,
    signal,
    errorCode: 'too_large',
    async readFallback({ makeError, makeAbortError }) {
      const buf = new Uint8Array(await messageLike.arrayBuffer());
      if (signal?.aborted) throw makeAbortError();
      if (buf.byteLength > maxBytes) throw makeError();
      return buf;
    },
    onChunk(chunk) {
      chunks.push(chunk);
    },
    finalize(total) {
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return out;
    }
  });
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
