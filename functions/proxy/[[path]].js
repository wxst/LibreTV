// functions/proxy/[[path]].js
import {
    SESSION_COOKIE_NAME,
    sha256Hex,
    verifySessionToken
} from '../../server-api/auth.mjs';
import {
    applyProxyCorsHeaders,
    combineSignal,
    isHttpsWebRequest
} from '../../server-api/http-utils.mjs';
import {
    DROPPED_PROXY_HEADERS,
    PROXY_CONTENT_SECURITY_POLICY,
    applyBaselineSecurityHeaders,
    buildProxyCacheControl,
    getTargetReferer,
    hasNonIdentityEncoding,
    isActiveContentMediaType,
    isLikelyApiUrl,
    isNoStoreContentType,
    isNullBodyStatus,
    isUpstreamAuthStatus,
    parseProxyTargetPath,
    resolveKvCacheTtl,
    stripTransformedValidators
} from '../../server-api/proxy-headers.mjs';
import {
    M3U8_CONTENT_TYPE,
    M3U8_MAX_BYTES,
    M3U8_MAX_CACHE_TTL,
    M3U8_SNIFF_LIMIT,
    inspectM3u8Prefix,
    isM3u8ContentType,
    isM3u8Payload,
    rewriteM3u8Playlist,
    samplePrefixBytes,
    toProxyUrl
} from '../../server-api/hls-rewrite.mjs';
import {
    isStealthMode,
    stealthErrorText,
    verifyWebRequestSession
} from '../../server-api/runtime-policy.mjs';
import { isValidPublicUrl } from '../../server-api/ssrf.mjs';
import {
    DEFAULT_MAX_REDIRECTS,
    DEFAULT_WEB_USER_AGENT,
    fetchWithSsrfRedirects
} from '../../server-api/web-fetch.mjs';

// --- 配置 (从 Cloudflare 环境变量读取) ---
// CACHE_TTL (例如 86400，最小值 60)
// USER_AGENTS_JSON (例如 ["UA1", "UA2"]) - JSON 字符串数组
// DEBUG (例如 false 或 true)
// PASSWORD / PASSWORD_HASH - 鉴权凭据（通过 HttpOnly 会话 Cookie 验证）
// SESSION_SECRET - 可选会话签名密钥
// --- 配置结束 ---

// 流式字节前缀嗅探替代扩展名猜测：无后缀分片及 '.m4s' / '.key' 等二进制资源直接透传不经 UTF-8 解码，无后缀 M3U8 仍触发改写。
const FETCH_TIMEOUT_MS = 15000;
const PROBE_MAX_BYTES = 2 * 1024 * 1024;
const MAX_KV_BYTES = 2 * 1024 * 1024;
const MIN_CACHE_TTL = 60;
const DEFAULT_CACHE_TTL = 86400;
const RETRYABLE_UPSTREAM_STATUSES = new Set([502, 503, 504]);
const RETRY_BACKOFF_MIN_MS = 150;
const RETRY_BACKOFF_MAX_MS = 300;
const MAX_TRANSIENT_RETRIES = 1;
const ENCODER = new TextEncoder();

function waitRetryBackoff(signal, minMs = RETRY_BACKOFF_MIN_MS, maxMs = RETRY_BACKOFF_MAX_MS) {
    if (signal?.aborted) {
        return Promise.reject(Object.assign(new Error('请求已取消'), { name: 'AbortError' }));
    }
    const span = Math.max(0, maxMs - minMs);
    const delayMs = minMs + Math.floor(Math.random() * (span + 1));
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('请求已取消'), { name: 'AbortError' }));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, delayMs);
        timer.unref?.();
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

function applyProxySecurityHeaders(headers, request, { includeNoStore = false, includeCsp = true } = {}) {
    return applyBaselineSecurityHeaders(headers, {
        isHttps: isHttpsWebRequest(request),
        includeNoStore,
        frameOptions: null,
        contentSecurityPolicy: includeCsp ? PROXY_CONTENT_SECURITY_POLICY : ''
    });
}

function isWithinKvLimit(text) {
    return typeof text === 'string' && ENCODER.encode(text).byteLength <= MAX_KV_BYTES;
}

function isUncacheableInKv(upstreamHeaders, contentType, finalUrl = '') {
    if (isNoStoreContentType(contentType) || isLikelyApiUrl(finalUrl)) return true;
    const cacheControl = upstreamHeaders?.get?.('cache-control') || '';
    return resolveKvCacheTtl(cacheControl, { maxTtl: DEFAULT_CACHE_TTL, minTtl: MIN_CACHE_TTL }) < MIN_CACHE_TTL;
}

function once(fn) {
    let called = false;
    return () => {
        if (called) return;
        called = true;
        fn?.();
    };
}

function wrapStreamWithCleanup(body, onDone) {
    const finish = once(onDone);
    if (!body || typeof body.getReader !== 'function') {
        finish();
        return body;
    }
    const reader = body.getReader();
    return new ReadableStream({
        async pull(controller) {
            try {
                const { done, value } = await reader.read();
                if (done) {
                    reader.releaseLock();
                    finish();
                    controller.close();
                    return;
                }
                controller.enqueue(value);
            } catch (error) {
                try { reader.releaseLock(); } catch {}
                finish();
                controller.error(error);
            }
        },
        cancel(reason) {
            finish();
            return reader.cancel(reason).finally(() => {
                try { reader.releaseLock(); } catch {}
            });
        }
    });
}

function createPrefixPassthroughStream(prefixChunks, reader, reachedEof, onDone) {
    const finish = once(onDone);
    let prefixIndex = 0;
    let eof = reachedEof;
    if (eof && prefixChunks.length === 0) {
        try { reader?.releaseLock?.(); } catch {}
        finish();
        return new ReadableStream({
            start(controller) {
                controller.close();
            }
        });
    }
    return new ReadableStream({
        async pull(controller) {
            if (prefixIndex < prefixChunks.length) {
                const chunk = prefixChunks[prefixIndex];
                prefixChunks[prefixIndex] = null;
                prefixIndex++;
                controller.enqueue(chunk);
                if (eof && prefixIndex >= prefixChunks.length) {
                    try { reader?.releaseLock?.(); } catch {}
                    finish();
                    controller.close();
                }
                return;
            }
            if (eof) {
                try { reader?.releaseLock?.(); } catch {}
                finish();
                controller.close();
                return;
            }
            try {
                const { done, value } = await reader.read();
                if (done) {
                    eof = true;
                    reader.releaseLock();
                    finish();
                    controller.close();
                    return;
                }
                controller.enqueue(value);
            } catch (error) {
                try { reader.releaseLock(); } catch {}
                finish();
                controller.error(error);
            }
        },
        cancel(reason) {
            prefixChunks.length = 0;
            finish();
            if (eof) {
                try { reader?.releaseLock?.(); } catch {}
                return;
            }
            return reader.cancel(reason).finally(() => {
                try { reader.releaseLock(); } catch {}
            });
        }
    });
}

function limitStreamBytes(body, maxBytes, onDone) {
    const finish = once(onDone);
    if (!body || typeof body.getReader !== 'function') {
        finish();
        return body;
    }
    const reader = body.getReader();
    let sent = 0;
    const stopAtLimit = async controller => {
        await reader.cancel('probe limit exceeded').catch(() => {});
        try { reader.releaseLock(); } catch {}
        finish();
        controller.close();
    };
    return new ReadableStream({
        async pull(controller) {
            try {
                while (true) {
                    const remaining = maxBytes - sent;
                    if (remaining <= 0) {
                        await stopAtLimit(controller);
                        return;
                    }
                    const { done, value } = await reader.read();
                    if (done) {
                        reader.releaseLock();
                        finish();
                        controller.close();
                        return;
                    }
                    if (!value || value.byteLength === 0) {
                        continue;
                    }
                    if (value.byteLength >= remaining) {
                        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
                        if (slice.byteLength > 0) {
                            controller.enqueue(slice);
                            sent += slice.byteLength;
                        }
                        await stopAtLimit(controller);
                        return;
                    }
                    sent += value.byteLength;
                    controller.enqueue(value);
                    return;
                }
            } catch (error) {
                try { reader.releaseLock(); } catch {}
                finish();
                controller.error(error);
            }
        },
        cancel(reason) {
            finish();
            return reader.cancel(reason).finally(() => {
                try { reader.releaseLock(); } catch {}
            });
        }
    });
}

async function kvCacheKey(prefix, targetUrl) {
    return `${prefix}:${await sha256Hex(targetUrl)}`;
}

async function validateAuth(request, env) {
    const session = await verifyWebRequestSession(request, env, {
        cookieName: SESSION_COOKIE_NAME,
        verifyToken: verifySessionToken
    });
    if (!session.configured) {
        console.error('服务器未设置 PASSWORD 或 PASSWORD_HASH 环境变量，代理访问被拒绝');
        return false;
    }
    return session.authenticated;
}

function buildProxyOptionsResponse(request, corsOrigin) {
    const headers = applyProxySecurityHeaders(new Headers(), request, {
        includeNoStore: true,
        includeCsp: false
    });
    applyProxyCorsHeaders(headers, corsOrigin, { preflight: true });
    return new Response(null, { status: 204, headers });
}

function buildStealthNotFoundResponse(request) {
    const headers = applyProxySecurityHeaders(new Headers({
        'Content-Type': 'text/plain; charset=utf-8'
    }), request, { includeNoStore: true });
    return new Response(request?.method === 'HEAD' ? null : 'Not Found', { status: 404, headers });
}

export async function onRequestOptions(context = {}) {
    const request = context?.request;
    const env = context?.env || {};
    const corsOrigin = typeof env.CORS_ORIGIN === 'string' ? env.CORS_ORIGIN.trim() : '';
    const stealthMode = isStealthMode(env);
    if (stealthMode && !corsOrigin && (!request || !(await validateAuth(request, env)))) {
        return buildStealthNotFoundResponse(request);
    }
    return buildProxyOptionsResponse(request, corsOrigin);
}

/**
 * 主要的 Pages Function 处理函数
 * 拦截发往 /proxy/* 的请求
 */
export async function onRequest(context) {
    const { request, env = {}, waitUntil } = context;
    const url = new URL(request.url);
    const isHead = request.method === 'HEAD';
    const corsOrigin = typeof env.CORS_ORIGIN === 'string' ? env.CORS_ORIGIN.trim() : '';
    const stealthMode = isStealthMode(env);
    const errorText = (defaultMessage, neutralMessage) => stealthErrorText(stealthMode, defaultMessage, neutralMessage);

    let cachedAuth = null;
    const ensureAuth = async () => {
        if (cachedAuth === null) {
            cachedAuth = await validateAuth(request, env);
        }
        return cachedAuth;
    };

    if (stealthMode && !corsOrigin && request.method !== 'GET' && !isHead) {
        if (!(await ensureAuth())) {
            return buildStealthNotFoundResponse(request);
        }
    }

    if (request.method === 'OPTIONS') {
        return buildProxyOptionsResponse(request, corsOrigin);
    }
    if (request.method !== 'GET' && !isHead) {
        const headers = applyProxySecurityHeaders(new Headers({
            'Content-Type': 'text/plain; charset=utf-8',
            'Allow': 'GET, HEAD, OPTIONS'
        }), request, { includeNoStore: true });
        applyProxyCorsHeaders(headers, corsOrigin);
        return new Response('Method Not Allowed', { status: 405, headers });
    }

    // 仅允许有效 HttpOnly 会话 Cookie 访问代理
    const isValidAuth = await ensureAuth();
    if (!isValidAuth) {
        const headers = applyProxySecurityHeaders(new Headers({
            'Content-Type': 'application/json; charset=utf-8'
        }), request, { includeNoStore: true });
        applyProxyCorsHeaders(headers, corsOrigin);
        return new Response(isHead ? null : JSON.stringify({
            success: false,
            error: errorText('代理访问未授权：请先登录验证会话', 'Unauthorized')
        }), {
            status: 401,
            headers
        });
    }

    const DEBUG_ENABLED = (env.DEBUG === 'true');
    const rawCacheTtl = parseInt(env.CACHE_TTL || String(DEFAULT_CACHE_TTL), 10);
    const CACHE_TTL = Number.isFinite(rawCacheTtl) && rawCacheTtl >= MIN_CACHE_TTL ? rawCacheTtl : DEFAULT_CACHE_TTL;
    const M3U8_CACHE_TTL = Math.min(CACHE_TTL, M3U8_MAX_CACHE_TTL);
    let USER_AGENTS = [DEFAULT_WEB_USER_AGENT];
    try {
        const agentsJson = env.USER_AGENTS_JSON;
        if (agentsJson) {
            const parsedAgents = JSON.parse(agentsJson);
            if (Array.isArray(parsedAgents) && parsedAgents.length > 0) {
                USER_AGENTS = parsedAgents;
            } else {
                logDebug('环境变量 USER_AGENTS_JSON 格式无效或为空，使用默认值');
            }
        }
    } catch (e) {
        logDebug(`解析环境变量 USER_AGENTS_JSON 失败: ${e.message}，使用默认值`);
    }

    function logDebug(message) {
        if (DEBUG_ENABLED) {
            console.log(`[Proxy Func] ${message}`);
        }
    }

    function scheduleCacheWrite(promise, label) {
        const guarded = Promise.resolve(promise).catch(kvError => {
            logDebug(`向 KV 写入缓存失败 (${label}): ${kvError.message}`);
        });
        if (typeof waitUntil === 'function') {
            waitUntil(guarded);
        }
    }

    function hardenProxyHeaders(headers, status = 200, { finalUrl = '', isM3u8 = false, range = false, probe = false } = {}) {
        const incomingCacheControl = headers.get('cache-control');
        const incomingContentLength = headers.get('content-length');
        const rawContentType = headers.get('content-type') || '';
        for (const name of DROPPED_PROXY_HEADERS) {
            headers.delete(name);
        }
        if (incomingContentLength !== null && status !== 204 && status !== 205) {
            headers.set('content-length', incomingContentLength);
        }
        if (isActiveContentMediaType(rawContentType)) {
            headers.set('content-type', 'text/plain; charset=utf-8');
        }
        headers.set('Cache-Control', buildProxyCacheControl(incomingCacheControl, {
            statusCode: status,
            contentType: rawContentType,
            finalUrl,
            probe,
            range,
            fallback: isM3u8 ? `private, max-age=${M3U8_CACHE_TTL}` : 'private, no-cache',
            maxAgeCap: isM3u8 ? M3U8_CACHE_TTL : CACHE_TTL
        }));
        applyProxyCorsHeaders(headers, corsOrigin);
        applyProxySecurityHeaders(headers, request);
        return headers;
    }

    function createResponse(body, status = 200, headers = {}, options = {}) {
        if (isUpstreamAuthStatus(status)) {
            if (body && typeof body.cancel === 'function') {
                body.cancel().catch(() => {});
            }
            const safeHeaders = hardenProxyHeaders(new Headers({
                'Content-Type': 'text/plain; charset=utf-8',
                'Cache-Control': 'no-store'
            }), 502);
            return new Response(isHead ? null : errorText('上游资源请求失败', 'Bad Gateway'), { status: 502, headers: safeHeaders });
        }
        const responseHeaders = hardenProxyHeaders(new Headers(headers), status, options);
        if (isHead || isNullBodyStatus(status)) {
            if (body && typeof body.cancel === 'function') {
                body.cancel().catch(() => {});
            }
            return new Response(null, { status, headers: responseHeaders });
        }
        return new Response(body, { status, headers: responseHeaders });
    }

    function createM3u8Response(content, upstreamCacheControl = '', finalUrl = '') {
        const headers = {
            'Content-Type': M3U8_CONTENT_TYPE
        };
        if (upstreamCacheControl) {
            headers['Cache-Control'] = upstreamCacheControl;
        }
        return createResponse(content, 200, headers, { finalUrl, isM3u8: true });
    }

    function getRandomUserAgent() {
        return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
    }

    async function safeFetch(initialUrl, headers, method = 'GET') {
        return fetchWithSsrfRedirects(initialUrl, {
            method,
            headersBuilder: currentUrl => {
                headers.set('Referer', getTargetReferer(currentUrl));
                return headers;
            },
            timeout: FETCH_TIMEOUT_MS,
            signal: request.signal,
            maxRedirects: DEFAULT_MAX_REDIRECTS,
            clearTimeoutOnHeaders: true
        });
    }

    async function fetchContentWithType(targetUrl, rangeHeader = '', method = 'GET') {
        const canRetryTransient = method === 'GET' || method === 'HEAD';
        const buildUpstreamHeaders = () => {
            const hdrs = new Headers({
                'User-Agent': getRandomUserAgent(),
                'Accept': '*/*',
                'Accept-Language': request.headers.get('Accept-Language') || 'zh-CN,zh;q=0.9,en;q=0.8',
                'Referer': getTargetReferer(targetUrl)
            });
            if (rangeHeader) {
                hdrs.set('Range', rangeHeader);
            }
            return hdrs;
        };

        try {
            logDebug(`开始直接请求: ${targetUrl}`);
            let fetched = null;
            for (let attempt = 0; ; attempt++) {
                const result = await safeFetch(targetUrl, buildUpstreamHeaders(), method);
                if (
                    canRetryTransient &&
                    RETRYABLE_UPSTREAM_STATUSES.has(result.response.status) &&
                    attempt < MAX_TRANSIENT_RETRIES &&
                    !request.signal?.aborted
                ) {
                    result.cleanup();
                    await result.response.body?.cancel?.().catch(() => {});
                    logDebug(`上游返回瞬态 ${result.response.status}，退避后重试 (${attempt + 1}/${MAX_TRANSIENT_RETRIES}): ${result.finalUrl}`);
                    await waitRetryBackoff(request.signal);
                    continue;
                }
                fetched = result;
                break;
            }
            const { response, finalUrl, cleanup } = fetched;

            if (isNullBodyStatus(response.status)) {
                cleanup();
                await response.body?.cancel?.().catch(() => {});
                const contentType = response.headers.get('Content-Type') || '';
                logDebug(`空体状态码响应: ${response.status} - ${finalUrl}`);
                return { content: null, contentType, responseHeaders: response.headers, isBinary: false, streamDirectly: true, status: response.status, finalUrl };
            }

            // 绝不透传第三方上游 401/407，避免触发前端全站登出
            if (isUpstreamAuthStatus(response.status)) {
                cleanup();
                await response.body?.cancel?.().catch(() => {});
                logDebug(`上游鉴权响应 ${response.status} 映射为 502 - ${finalUrl}`);
                const err = new Error(`上游返回 HTTP ${response.status}`);
                err.status = 502;
                throw err;
            }

            const contentType = response.headers.get('Content-Type') || '';

            // 对齐 server.mjs：非 401/407 的 4xx 透传状态码（由 createResponse 补齐 no-store、内容类型净化与安全头）
            if (response.status >= 400 && response.status < 500) {
                logDebug(`透传上游 4xx 状态码: ${response.status} ${response.statusText} - ${finalUrl}`);
                if (method === 'HEAD') {
                    cleanup();
                    await response.body?.cancel?.().catch(() => {});
                    return { content: null, contentType, responseHeaders: response.headers, isBinary: true, streamDirectly: true, status: response.status, finalUrl };
                }
                const content = wrapStreamWithCleanup(response.body, cleanup);
                return { content, contentType, responseHeaders: response.headers, isBinary: true, streamDirectly: true, status: response.status, finalUrl };
            }

            if (!response.ok) {
                cleanup();
                await response.body?.cancel?.().catch(() => {});
                logDebug(`请求失败: ${response.status} ${response.statusText} - ${finalUrl}`);
                const err = new Error(`上游返回 HTTP ${response.status}`);
                err.status = 502;
                throw err;
            }

            const declaredM3u8ContentType = isM3u8ContentType(contentType);
            if (method === 'HEAD') {
                cleanup();
                await response.body?.cancel?.().catch(() => {});
                logDebug(`HEAD 请求成功: ${finalUrl}, Content-Type: ${contentType}`);
                return { content: null, contentType, responseHeaders: response.headers, isBinary: true, streamDirectly: true, status: response.status, finalUrl };
            }

            // Range 或非 200 响应直接流式透传 response.body，避免 128 MB Worker OOM，并在流完成/取消时释放 signal 监听。
            if (Boolean(rangeHeader) || response.status !== 200) {
                const content = wrapStreamWithCleanup(response.body, cleanup);
                logDebug(`请求成功: ${finalUrl}, Content-Type: ${contentType}, stream=true`);
                return { content, contentType, responseHeaders: response.headers, isBinary: true, streamDirectly: true, status: response.status, finalUrl };
            }

            if (!response.body || typeof response.body.getReader !== 'function') {
                cleanup();
                if (declaredM3u8ContentType) {
                    const err = new Error('上游响应不是有效的 M3U8 播放列表');
                    err.status = 502;
                    throw err;
                }
                logDebug(`请求成功: ${finalUrl}, Content-Type: ${contentType}, stream=true`);
                return { content: response.body, contentType, responseHeaders: response.headers, isBinary: true, streamDirectly: true, status: response.status, finalUrl };
            }

            // 统一通过 ReadableStream 嗅探首 <=144B 前缀字节调 inspectM3u8Prefix：
            // 仅命中 #EXTM3U 时才按 2 MiB 上限缓冲 UTF-8 解码并改写；显式 M3U8 Content-Type 但非 #EXTM3U 时立即 cancel 返回 502（对齐 server.mjs）；
            // 其余原样拼接首段字节与剩余流二进制透传（不经 TextDecoder）。
            const reader = response.body.getReader();
            const prefixChunks = [];
            let bufferedBytes = 0;
            let reachedEof = false;
            let verdict = 'need_more';

            const bodyTimer = combineSignal(FETCH_TIMEOUT_MS, request.signal);
            const bodySignal = bodyTimer.signal;
            const makeBodyAbortError = () => {
                if (bodySignal?.reason instanceof Error) return bodySignal.reason;
                return Object.assign(new Error('读取上游响应超时或已取消'), { name: 'AbortError' });
            };
            let onBodyAbort = null;
            const abortPromise = bodySignal
                ? new Promise((_, reject) => {
                      onBodyAbort = () => {
                          reject(makeBodyAbortError());
                          reader.cancel('读取上游响应超时或已取消').catch(() => {});
                      };
                      if (bodySignal.aborted) {
                          onBodyAbort();
                      } else {
                          bodySignal.addEventListener('abort', onBodyAbort, { once: true });
                      }
                  })
                : null;
            abortPromise?.catch(() => {});

            const stopBodyGuard = () => {
                if (bodySignal && onBodyAbort) {
                    bodySignal.removeEventListener('abort', onBodyAbort);
                    onBodyAbort = null;
                }
                bodyTimer.cleanup();
            };

            const readNextChunk = async () => {
                if (bodySignal?.aborted) {
                    throw makeBodyAbortError();
                }
                const readPromise = reader.read();
                if (abortPromise) readPromise.catch(() => {});
                const result = abortPromise
                    ? await Promise.race([readPromise, abortPromise])
                    : await readPromise;
                if (bodySignal?.aborted) {
                    throw makeBodyAbortError();
                }
                return result;
            };

            try {
                while (verdict === 'need_more' && bufferedBytes < M3U8_SNIFF_LIMIT) {
                    const { done, value } = await readNextChunk();
                    if (done) {
                        reachedEof = true;
                        break;
                    }
                    if (value && value.byteLength > 0) {
                        const bytes = value instanceof Uint8Array
                            ? value
                            : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
                        prefixChunks.push(bytes);
                        bufferedBytes += bytes.byteLength;
                        verdict = inspectM3u8Prefix(samplePrefixBytes(prefixChunks, M3U8_SNIFF_LIMIT));
                    }
                }
            } catch (readError) {
                stopBodyGuard();
                try { reader.releaseLock(); } catch {}
                cleanup();
                throw readError;
            }

            if (verdict === 'need_more' && reachedEof && bufferedBytes > 0) {
                const sample = samplePrefixBytes(prefixChunks, M3U8_SNIFF_LIMIT);
                const withEol = new Uint8Array(sample.byteLength + 1);
                withEol.set(sample, 0);
                withEol[sample.byteLength] = 0x0a;
                verdict = inspectM3u8Prefix(withEol);
            }

            if (verdict === 'yes') {
                try {
                    const rawLength = response.headers.get('content-length');
                    if (rawLength !== null && String(rawLength).trim() !== '') {
                        const declaredLength = Number(rawLength);
                        if (Number.isFinite(declaredLength) && declaredLength > M3U8_MAX_BYTES) {
                            if (!reachedEof) await reader.cancel('上游响应超过大小限制').catch(() => {});
                            const err = new Error('上游响应超过大小限制');
                            err.status = 413;
                            throw err;
                        }
                    }
                    if (bufferedBytes > M3U8_MAX_BYTES) {
                        if (!reachedEof) await reader.cancel('上游响应超过大小限制').catch(() => {});
                        const err = new Error('上游响应超过大小限制');
                        err.status = 413;
                        throw err;
                    }
                    const decoder = new TextDecoder('utf-8');
                    let total = bufferedBytes;
                    let content = '';
                    for (const chunk of prefixChunks) {
                        content += decoder.decode(chunk, { stream: true });
                    }
                    while (!reachedEof) {
                        const { done, value } = await readNextChunk();
                        if (done) {
                            reachedEof = true;
                            break;
                        }
                        if (value && value.byteLength > 0) {
                            total += value.byteLength;
                            if (total > M3U8_MAX_BYTES) {
                                await reader.cancel('上游响应超过大小限制').catch(() => {});
                                const err = new Error('上游响应超过大小限制');
                                err.status = 413;
                                throw err;
                            }
                            content += decoder.decode(value, { stream: true });
                        }
                    }
                    content += decoder.decode();
                    logDebug(`请求成功: ${finalUrl}, Content-Type: ${contentType}, stream=false (sniffed M3U8)`);
                    return { content, contentType, responseHeaders: response.headers, isBinary: false, streamDirectly: false, status: response.status, finalUrl };
                } finally {
                    stopBodyGuard();
                    try { reader.releaseLock(); } catch {}
                    cleanup();
                }
            }

            if (declaredM3u8ContentType) {
                stopBodyGuard();
                if (!reachedEof) await reader.cancel('invalid m3u8').catch(() => {});
                try { reader.releaseLock(); } catch {}
                cleanup();
                logDebug(`上游声明为 M3U8 但前缀嗅探非 #EXTM3U: ${finalUrl}`);
                const err = new Error('上游响应不是有效的 M3U8 播放列表');
                err.status = 502;
                throw err;
            }

            stopBodyGuard();
            const passthrough = createPrefixPassthroughStream(prefixChunks, reader, reachedEof, cleanup);
            logDebug(`请求成功: ${finalUrl}, Content-Type: ${contentType}, stream=true`);
            return { content: passthrough, contentType, responseHeaders: response.headers, isBinary: true, streamDirectly: true, status: response.status, finalUrl };
        } catch (error) {
            if (error?.status === 403 || error?.status === 413 || error?.status === 502) {
                throw error;
            }
            logDebug(`请求彻底失败: ${targetUrl}: ${error.message}`);
            const err = new Error('上游资源请求失败');
            err.status = 502;
            throw err;
        }
    }

    // 与 Node server.mjs 一致：主列表与媒体列表统一走 rewriteM3u8Playlist，保留多码率 ABR 与独立音轨/字幕。
    function rewriteProxyM3u8(playlistUrl, content) {
        return rewriteM3u8Playlist(content, playlistUrl, {
            rewriteUrl: toProxyUrl,
            onInvalidUrl: 'drop',
            preserveEmptyLines: false,
            preserveDataUriAttributes: true,
            requireHeader: true,
            onRewrite: DEBUG_ENABLED
                ? ({ kind, original, resolved }) => logDebug(`处理 ${kind} URI: 原始='${original}', 绝对='${resolved}'`)
                : null
        });
    }

    try {
        const parsedTarget = parseProxyTargetPath(url.pathname);
        if (!parsedTarget.ok) {
            logDebug(`无效的代理请求路径: ${url.pathname}`);
            if (parsedTarget.reason === 'not_found') {
                return createResponse(errorText('页面未找到', 'Not Found'), 404, { 'Cache-Control': 'no-store' });
            }
            return createResponse(
                errorText('无效的代理请求。路径应为 /proxy/<经过编码的URL>', 'Bad Request'),
                400,
                { 'Cache-Control': 'no-store' }
            );
        }
        const targetUrl = parsedTarget.targetUrl;

        if (!isValidPublicUrl(targetUrl)) {
            return createResponse(errorText('禁止访问私有或本地网络地址', 'Forbidden'), 403, { 'Cache-Control': 'no-store' });
        }

        // 测速探针最多读取 2 MiB，不进入常规缓存，流式硬限字节数透传上游响应。
        if (url.searchParams.get('probe') === '1') {
            const range = request.headers.get('Range') || '';
            const rangeEnd = /^bytes=0-(\d+)$/.exec(range);
            if (!rangeEnd || Number(rangeEnd[1]) >= PROBE_MAX_BYTES) {
                return createResponse(errorText('无效的测速范围', 'Bad Request'), 400, { 'Cache-Control': 'no-store' });
            }
            const probeHeaders = new Headers({
                'User-Agent': getRandomUserAgent(),
                'Accept': '*/*',
                'Referer': getTargetReferer(targetUrl),
                'Range': range
            });
            let probeFetchResult;
            try {
                probeFetchResult = await safeFetch(targetUrl, probeHeaders, isHead ? 'HEAD' : 'GET');
            } catch (error) {
                if (error?.status === 403 || error?.status === 413 || error?.status === 502) {
                    throw error;
                }
                logDebug(`测速探针请求失败: ${targetUrl}: ${error.message}`);
                const err = new Error('上游资源请求失败');
                err.status = 502;
                throw err;
            }
            const { response: upstream, cleanup } = probeFetchResult;
            if (isUpstreamAuthStatus(upstream.status)) {
                cleanup();
                await upstream.body?.cancel?.().catch(() => {});
                logDebug(`测速探针上游返回 ${upstream.status}，映射为 502: ${targetUrl}`);
                return createResponse(errorText('上游资源请求失败', 'Bad Gateway'), 502, { 'Cache-Control': 'no-store' });
            }
            const responseHeaders = new Headers({
                'Content-Type': upstream.headers.get('Content-Type') || 'application/octet-stream',
                'Cache-Control': 'no-store'
            });
            const contentRange = upstream.headers.get('Content-Range');
            if (contentRange) responseHeaders.set('Content-Range', contentRange);
            if (isHead || isNullBodyStatus(upstream.status)) {
                cleanup();
                await upstream.body?.cancel?.().catch(() => {});
                return createResponse(null, upstream.status, responseHeaders, { probe: true });
            }
            const cappedBody = limitStreamBytes(upstream.body, PROBE_MAX_BYTES, cleanup);
            return createResponse(cappedBody, upstream.status, responseHeaders, { probe: true });
        }

        const rangeHeader = request.headers.get('Range') || '';
        logDebug(`收到代理请求: ${targetUrl}`);

        const cacheKey = await kvCacheKey('proxy_raw', targetUrl);
        const kvNamespace = !rangeHeader && !isHead && !isLikelyApiUrl(targetUrl) ? (env.LIBRETV_PROXY_KV || null) : null;

        if (kvNamespace) {
            let cachedData = null;
            try {
                const cachedDataJson = await kvNamespace.get(cacheKey);
                if (cachedDataJson) {
                    logDebug(`[缓存命中] 原始内容: ${targetUrl}`);
                    cachedData = JSON.parse(cachedDataJson);
                }
            } catch (kvError) {
                logDebug(`从 KV 读取或解析缓存失败 (${cacheKey}): ${kvError.message}`);
            }

            if (cachedData && typeof cachedData === 'object') {
                const content = cachedData.body;
                const cachedFinalUrl = cachedData.finalUrl || targetUrl;
                const cachedCacheControl = typeof cachedData.cacheControl === 'string' ? cachedData.cacheControl : '';
                let headers = {};
                try { headers = JSON.parse(cachedData.headers); } catch {}
                const contentType = headers['content-type'] || headers['Content-Type'] || '';

                if (!isLikelyApiUrl(cachedFinalUrl) && !isNoStoreContentType(contentType)) {
                    if (isM3u8Payload(content)) {
                        return createM3u8Response(rewriteProxyM3u8(cachedFinalUrl, content), cachedCacheControl, cachedFinalUrl);
                    }
                    if (isM3u8ContentType(contentType)) {
                        return createResponse(errorText('上游资源请求失败', 'Bad Gateway'), 502, { 'Cache-Control': 'no-store' });
                    }
                }
            }
        }

        const { content, contentType, responseHeaders, isBinary, streamDirectly, status, finalUrl } = await fetchContentWithType(targetUrl, rangeHeader, isHead ? 'HEAD' : 'GET');
        const upstreamCacheControl = responseHeaders.get('cache-control') || '';

        const textM3u8Candidate = !isHead && !isBinary && !streamDirectly && !rangeHeader;
        const payloadIsM3u8 = textM3u8Candidate && isM3u8Payload(content);
        if (textM3u8Candidate && isM3u8ContentType(contentType) && !payloadIsM3u8) {
            logDebug(`上游声明为 M3U8 但内容非 #EXTM3U: ${finalUrl}`);
            return createResponse(errorText('上游资源请求失败', 'Bad Gateway'), 502, { 'Cache-Control': 'no-store' });
        }

        const kvTtl = resolveKvCacheTtl(upstreamCacheControl, { maxTtl: M3U8_CACHE_TTL, minTtl: MIN_CACHE_TTL });
        if (
            payloadIsM3u8 &&
            status === 200 &&
            !isBinary && kvNamespace &&
            !isUncacheableInKv(responseHeaders, contentType, finalUrl) &&
            kvTtl >= MIN_CACHE_TTL
        ) {
            const headersToCache = {};
            responseHeaders.forEach((value, key) => {
                const lowerKey = key.toLowerCase();
                if (!DROPPED_PROXY_HEADERS.has(lowerKey)) {
                    headersToCache[lowerKey] = value;
                }
            });
            const serialized = JSON.stringify({
                body: content,
                finalUrl,
                cacheControl: upstreamCacheControl,
                headers: JSON.stringify(headersToCache)
            });
            if (isWithinKvLimit(serialized)) {
                scheduleCacheWrite(
                    kvNamespace.put(cacheKey, serialized, { expirationTtl: kvTtl }),
                    cacheKey
                );
                logDebug(`已将原始内容写入缓存 (TTL=${kvTtl}s): ${targetUrl}`);
            } else {
                logDebug(`响应体超过 KV 缓存上限，跳过写入: ${targetUrl}`);
            }
        }

        if (payloadIsM3u8) {
            logDebug(`内容是 M3U8，开始处理: ${finalUrl}`);
            return createM3u8Response(rewriteProxyM3u8(finalUrl, content), upstreamCacheControl, finalUrl);
        }

        logDebug(`内容不是 M3U8 (类型: ${contentType})，直接返回: ${finalUrl}`);
        const finalHeaders = new Headers(responseHeaders);
        const hasEncoding = hasNonIdentityEncoding(finalHeaders.get('content-encoding'));
        finalHeaders.delete('Content-Encoding');
        // 响应体已由运行时解压后，原强验证器与字节范围声明已失效（对齐 server.mjs / RFC 9110 §8.8.3）
        if (hasEncoding) {
            stripTransformedValidators(finalHeaders);
        }
        if (!streamDirectly || hasEncoding || isNullBodyStatus(status)) {
            finalHeaders.delete('Content-Length');
        }
        return createResponse(content, status, finalHeaders, { finalUrl, range: Boolean(rangeHeader) });
    } catch (error) {
        if (error?.status === 403) {
            return createResponse(errorText('禁止访问私有或本地网络地址', 'Forbidden'), 403, { 'Cache-Control': 'no-store' });
        }
        if (error?.status === 413) {
            return createResponse(errorText('响应内容超过大小限制', 'Payload Too Large'), 413, { 'Cache-Control': 'no-store' });
        }
        if (error?.status === 502) {
            logDebug(`代理上游请求失败: ${error.message}`);
            return createResponse(errorText('上游资源请求失败', 'Bad Gateway'), 502, { 'Cache-Control': 'no-store' });
        }
        logDebug(`处理代理请求时发生严重错误: ${error.message}`);
        return createResponse(errorText('代理处理错误', 'Internal Server Error'), 500, { 'Cache-Control': 'no-store' });
    }
}
