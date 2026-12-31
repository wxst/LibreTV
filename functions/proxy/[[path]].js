// functions/proxy/[[path]].js
import {
    SESSION_COOKIE_NAME,
    parseCookies,
    resolvePasswordHash,
    sha256Hex,
    verifySessionToken
} from '../../server-api/auth.mjs';
import {
    appendVaryValue,
    buildProxyCorsHeaders,
    isHttpsWebRequest,
    readResponseTextWithLimit
} from '../../server-api/http-utils.mjs';
import {
    DROPPED_PROXY_HEADERS,
    HSTS_HEADER,
    PERMISSIONS_POLICY,
    PROXY_CONTENT_SECURITY_POLICY,
    buildProxyCacheControl,
    getTargetReferer,
    isActiveContentMediaType,
    isLikelyApiUrl,
    isNoStoreContentType,
    isNullBodyStatus,
    isUpstreamAuthStatus,
    parseMaxAgeSeconds,
    resolveKvCacheTtl
} from '../../server-api/proxy-headers.mjs';
import {
    M3U8_CONTENT_TYPE,
    M3U8_MAX_CACHE_TTL,
    M3U8_SNIFF_LIMIT,
    findFallbackPlaylistUrl,
    hasExtXMedia,
    inspectM3u8Prefix,
    isM3u8ContentType,
    isM3u8Payload,
    isMasterPlaylist,
    parseMasterVariants,
    pickHighestBandwidthVariant,
    rewriteM3u8Playlist,
    toProxyUrl
} from '../../server-api/hls-rewrite.mjs';
import { isValidPublicUrl, stripUrlCredentialsAndHash } from '../../server-api/ssrf.mjs';
import {
    DEFAULT_MAX_REDIRECTS,
    DEFAULT_WEB_USER_AGENT,
    fetchWithSsrfRedirects
} from '../../server-api/web-fetch.mjs';

// --- 配置 (从 Cloudflare 环境变量读取) ---
// CACHE_TTL (例如 86400，最小值 60)
// MAX_RECURSION (例如 5)
// USER_AGENTS_JSON (例如 ["UA1", "UA2"]) - JSON 字符串数组
// DEBUG (例如 false 或 true)
// PASSWORD / PASSWORD_HASH - 鉴权凭据（通过 HttpOnly 会话 Cookie 验证）
// SESSION_SECRET - 可选会话签名密钥
// --- 配置结束 ---

// 流式字节前缀嗅探替代扩展名猜测：无后缀分片及 '.m4s' / '.key' 等二进制资源直接透传不经 UTF-8 解码，无后缀 M3U8 仍触发改写。
const FETCH_TIMEOUT_MS = 15000;
const PROBE_MAX_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_KV_BYTES = 2 * 1024 * 1024;
const MIN_CACHE_TTL = 60;
const DEFAULT_CACHE_TTL = 86400;
const ENCODER = new TextEncoder();

function applyProxySecurityHeaders(headers, request) {
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Referrer-Policy', 'no-referrer');
    headers.set('Permissions-Policy', PERMISSIONS_POLICY);
    headers.set('Content-Security-Policy', PROXY_CONTENT_SECURITY_POLICY);
    if (isHttpsWebRequest(request)) {
        headers.set('Strict-Transport-Security', HSTS_HEADER);
    }
}

function applyProxyCorsHeaders(headers, corsOrigin, { preflight = false } = {}) {
    const cors = buildProxyCorsHeaders(corsOrigin, { preflight });
    for (const [key, value] of Object.entries(cors)) {
        if (key.toLowerCase() === 'vary') {
            headers.set('Vary', appendVaryValue(headers.get('Vary'), value));
        } else {
            headers.set(key, value);
        }
    }
}

function isWithinKvLimit(text) {
    return typeof text === 'string' && ENCODER.encode(text).byteLength <= MAX_KV_BYTES;
}

function isUncacheableInKv(upstreamHeaders, contentType, finalUrl = '') {
    if (isNoStoreContentType(contentType) || isLikelyApiUrl(finalUrl)) return true;
    const cacheControl = upstreamHeaders?.get?.('cache-control') || '';
    return resolveKvCacheTtl(cacheControl, { maxTtl: DEFAULT_CACHE_TTL, minTtl: MIN_CACHE_TTL }) < MIN_CACHE_TTL;
}

function pickStricterCacheControl(first, second) {
    const a = String(first || '').trim();
    const b = String(second || '').trim();
    if (!a) return b;
    if (!b) return a;
    if (/\bno-store\b/i.test(a) || /\bno-store\b/i.test(b)) return 'no-store';
    if (/\bno-cache\b/i.test(a) || /\bno-cache\b/i.test(b)) return 'no-cache';
    const parts = [];
    const maxA = parseMaxAgeSeconds(a);
    const maxB = parseMaxAgeSeconds(b);
    if (maxA !== null && maxB !== null) {
        parts.push(`max-age=${Math.min(maxA, maxB)}`);
    } else if (maxA !== null) {
        parts.push(`max-age=${maxA}`);
    } else if (maxB !== null) {
        parts.push(`max-age=${maxB}`);
    }
    if (/\bmust-revalidate\b/i.test(a) || /\bmust-revalidate\b/i.test(b)) {
        parts.push('must-revalidate');
    }
    return parts.length ? parts.join(', ') : a;
}

function isBlockedTargetUrl(urlStr) {
    return !isValidPublicUrl(urlStr);
}

function once(fn) {
    let called = false;
    return () => {
        if (called) return;
        called = true;
        fn?.();
    };
}

function samplePrefixBytes(chunks, limit = M3U8_SNIFF_LIMIT) {
    if (chunks.length === 1) {
        return chunks[0].byteLength > limit ? chunks[0].subarray(0, limit) : chunks[0];
    }
    let total = 0;
    for (const chunk of chunks) {
        total += chunk.byteLength;
        if (total >= limit) {
            total = limit;
            break;
        }
    }
    const sample = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        const copyLen = Math.min(chunk.byteLength, total - offset);
        if (copyLen > 0) {
            sample.set(chunk.subarray(0, copyLen), offset);
            offset += copyLen;
        }
        if (offset >= total) break;
    }
    return sample;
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
                const remaining = maxBytes - sent;
                if (remaining <= 0) {
                    await reader.cancel('probe limit exceeded').catch(() => {});
                    try { reader.releaseLock(); } catch {}
                    finish();
                    controller.close();
                    return;
                }
                if (value.byteLength > remaining) {
                    controller.enqueue(value.subarray(0, remaining));
                    sent += remaining;
                    await reader.cancel('probe limit exceeded').catch(() => {});
                    try { reader.releaseLock(); } catch {}
                    finish();
                    controller.close();
                    return;
                }
                sent += value.byteLength;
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

async function kvCacheKey(prefix, targetUrl) {
    return `${prefix}:${await sha256Hex(targetUrl)}`;
}

async function validateAuth(request, env) {
    const canonicalHash = await resolvePasswordHash({
        password: env.PASSWORD || '',
        passwordHash: env.PASSWORD_HASH || ''
    });
    if (!canonicalHash) {
        console.error('服务器未设置 PASSWORD 或 PASSWORD_HASH 环境变量，代理访问被拒绝');
        return false;
    }

    const cookies = parseCookies(request.headers.get('Cookie') || '');
    const token = cookies[SESSION_COOKIE_NAME] || '';
    if (!token) {
        return false;
    }
    const sessionSecret = typeof env.SESSION_SECRET === 'string' ? env.SESSION_SECRET.trim() : '';
    return await verifySessionToken(token, canonicalHash, Date.now(), sessionSecret);
}

export async function onRequestOptions(context) {
    const corsOrigin = typeof context?.env?.CORS_ORIGIN === 'string' ? context.env.CORS_ORIGIN.trim() : '';
    const headers = new Headers({
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Permissions-Policy': PERMISSIONS_POLICY
    });
    applyProxyCorsHeaders(headers, corsOrigin, { preflight: true });
    if (isHttpsWebRequest(context?.request)) {
        headers.set('Strict-Transport-Security', HSTS_HEADER);
    }
    return new Response(null, { status: 204, headers });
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

    if (request.method === 'OPTIONS') {
        return onRequestOptions(context);
    }
    if (request.method !== 'GET' && !isHead) {
        const headers = new Headers({
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            'Allow': 'GET, HEAD, OPTIONS'
        });
        applyProxyCorsHeaders(headers, corsOrigin);
        applyProxySecurityHeaders(headers, request);
        return new Response('Method Not Allowed', { status: 405, headers });
    }

    // 仅允许有效 HttpOnly 会话 Cookie 访问代理
    const isValidAuth = await validateAuth(request, env);
    if (!isValidAuth) {
        const headers = new Headers({
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store'
        });
        applyProxyCorsHeaders(headers, corsOrigin);
        applyProxySecurityHeaders(headers, request);
        return new Response(isHead ? null : JSON.stringify({
            success: false,
            error: '代理访问未授权：请先登录验证会话'
        }), {
            status: 401,
            headers
        });
    }

    const DEBUG_ENABLED = (env.DEBUG === 'true');
    const rawCacheTtl = parseInt(env.CACHE_TTL || String(DEFAULT_CACHE_TTL), 10);
    const CACHE_TTL = Number.isFinite(rawCacheTtl) && rawCacheTtl >= MIN_CACHE_TTL ? rawCacheTtl : DEFAULT_CACHE_TTL;
    const M3U8_CACHE_TTL = Math.min(CACHE_TTL, M3U8_MAX_CACHE_TTL);
    const rawMaxRecursion = parseInt(env.MAX_RECURSION || '5', 10);
    const MAX_RECURSION = Number.isFinite(rawMaxRecursion) && rawMaxRecursion >= 0 ? rawMaxRecursion : 5;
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

    function getTargetUrlFromPath(pathname) {
        const encodedUrl = pathname.replace(/^\/proxy\//, '');
        if (!encodedUrl) return null;
        try {
            const decodedUrl = decodeURIComponent(encodedUrl);
            if (!/^https?:\/\//i.test(decodedUrl)) {
                logDebug(`无效的目标URL格式 (解码后): ${decodedUrl}`);
                return null;
            }
            return stripUrlCredentialsAndHash(decodedUrl).href;
        } catch (e) {
            logDebug(`解码目标URL时出错: ${encodedUrl} - ${e.message}`);
            return null;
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
            return new Response(isHead ? null : '上游资源请求失败', { status: 502, headers: safeHeaders });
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
        const headers = new Headers({
            'User-Agent': getRandomUserAgent(),
            'Accept': '*/*',
            'Accept-Language': request.headers.get('Accept-Language') || 'zh-CN,zh;q=0.9,en;q=0.8',
            'Referer': getTargetReferer(targetUrl)
        });
        if (rangeHeader) {
            headers.set('Range', rangeHeader);
        }

        try {
            logDebug(`开始直接请求: ${targetUrl}`);
            const { response, finalUrl, cleanup } = await safeFetch(targetUrl, headers, method);

            if (isNullBodyStatus(response.status)) {
                cleanup();
                await response.body?.cancel?.().catch(() => {});
                const contentType = response.headers.get('Content-Type') || '';
                logDebug(`空体状态码响应: ${response.status} - ${finalUrl}`);
                return { content: null, contentType, responseHeaders: response.headers, isBinary: false, streamDirectly: true, status: response.status, finalUrl };
            }

            if (!response.ok) {
                cleanup();
                await response.body?.cancel?.().catch(() => {});
                logDebug(`请求失败: ${response.status} ${response.statusText} - ${finalUrl}`);
                const err = new Error(`上游返回 HTTP ${response.status}`);
                err.status = 502;
                throw err;
            }

            const contentType = response.headers.get('Content-Type') || '';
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

            // 显式声明为 M3U8 Content-Type 时缓冲解码并校验 #EXTM3U（兼容伪 M3U8 返回 502 及 2 MiB 上限 413）。
            if (isM3u8ContentType(contentType)) {
                let content;
                try {
                    content = await readResponseTextWithLimit(response, MAX_TEXT_BYTES, {
                        message: '上游响应超过大小限制',
                        status: 413
                    });
                } finally {
                    cleanup();
                }
                logDebug(`请求成功: ${finalUrl}, Content-Type: ${contentType}, stream=false`);
                return { content, contentType, responseHeaders: response.headers, isBinary: false, streamDirectly: false, status: response.status, finalUrl };
            }

            if (!response.body || typeof response.body.getReader !== 'function') {
                cleanup();
                logDebug(`请求成功: ${finalUrl}, Content-Type: ${contentType}, stream=true`);
                return { content: response.body, contentType, responseHeaders: response.headers, isBinary: true, streamDirectly: true, status: response.status, finalUrl };
            }

            // 其余响应通过 ReadableStream 读取首 <=144B 前缀字节调 inspectM3u8Prefix：
            // 仅命中 #EXTM3U 时才缓冲 UTF-8 解码并改写；其余原样拼接首段字节与剩余流二进制透传（不经 TextDecoder）。
            const reader = response.body.getReader();
            const prefixChunks = [];
            let bufferedBytes = 0;
            let reachedEof = false;
            let verdict = 'need_more';

            try {
                while (verdict === 'need_more' && bufferedBytes < M3U8_SNIFF_LIMIT) {
                    const { done, value } = await reader.read();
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
                        if (Number.isFinite(declaredLength) && declaredLength > MAX_TEXT_BYTES) {
                            if (!reachedEof) await reader.cancel('上游响应超过大小限制').catch(() => {});
                            const err = new Error('上游响应超过大小限制');
                            err.status = 413;
                            throw err;
                        }
                    }
                    if (bufferedBytes > MAX_TEXT_BYTES) {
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
                        const { done, value } = await reader.read();
                        if (done) {
                            reachedEof = true;
                            break;
                        }
                        if (value && value.byteLength > 0) {
                            total += value.byteLength;
                            if (total > MAX_TEXT_BYTES) {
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
                    try { reader.releaseLock(); } catch {}
                    cleanup();
                }
            }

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

    function processMediaPlaylist(playlistUrl, content) {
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

    async function processM3u8Content(targetUrl, content, recursionDepth = 0, env, upstreamCacheControl = '') {
        if (!isM3u8Payload(content)) {
            const err = new Error('上游响应不是有效的 M3U8 播放列表');
            err.status = 502;
            throw err;
        }
        if (isMasterPlaylist(content)) {
            logDebug(`检测到主播放列表: ${targetUrl}`);
            return await processMasterPlaylist(targetUrl, content, recursionDepth, env, upstreamCacheControl);
        }
        logDebug(`检测到媒体播放列表: ${targetUrl}`);
        return { content: processMediaPlaylist(targetUrl, content), cacheControl: upstreamCacheControl };
    }

    async function processMasterPlaylist(playlistUrl, content, recursionDepth, env, upstreamCacheControl = '') {
        if (recursionDepth > MAX_RECURSION) {
            const err = new Error(`处理主列表时递归层数过多 (${MAX_RECURSION})`);
            err.status = 502;
            throw err;
        }

        // 存在独立音轨/字幕轨道时保留主列表结构，逐行重写 URI= 与变体地址，避免丢音轨/字幕。
        if (hasExtXMedia(content)) {
            logDebug(`主列表含 #EXT-X-MEDIA 轨道，保留主列表并重写 URI: ${playlistUrl}`);
            return { content: processMediaPlaylist(playlistUrl, content), cacheControl: upstreamCacheControl };
        }

        const variants = parseMasterVariants(content, playlistUrl);
        const bestVariant = pickHighestBandwidthVariant(variants);
        let bestVariantUrl = bestVariant?.url || '';
        const highestBandwidth = bestVariant ? bestVariant.bandwidth : -1;

        if (!bestVariantUrl) {
            logDebug(`主列表中未找到 BANDWIDTH 或 STREAM-INF，尝试查找第一个子列表引用: ${playlistUrl}`);
            bestVariantUrl = findFallbackPlaylistUrl(content, playlistUrl) || '';
            if (bestVariantUrl) {
                logDebug(`备选方案：找到第一个子列表引用: ${bestVariantUrl}`);
            }
        }

        if (!bestVariantUrl) {
            logDebug(`在主列表 ${playlistUrl} 中未找到任何有效的子播放列表 URL，按媒体列表处理原始内容。`);
            return { content: processMediaPlaylist(playlistUrl, content), cacheControl: upstreamCacheControl };
        }

        const cacheKey = await kvCacheKey('m3u8_processed', bestVariantUrl);
        const kvNamespace = !isLikelyApiUrl(bestVariantUrl) ? (env.LIBRETV_PROXY_KV || null) : null;

        if (kvNamespace) {
            try {
                const cachedContent = await kvNamespace.get(cacheKey);
                if (cachedContent) {
                    logDebug(`[缓存命中] 主列表的子列表: ${bestVariantUrl}`);
                    return { content: cachedContent, cacheControl: upstreamCacheControl };
                }
            } catch (kvError) {
                logDebug(`从 KV 读取缓存失败 (${cacheKey}): ${kvError.message}`);
            }
        }

        logDebug(`选择的子列表 (带宽: ${highestBandwidth}): ${bestVariantUrl}`);
        const {
            content: variantContent,
            contentType: variantContentType,
            responseHeaders: variantResponseHeaders,
            isBinary: variantIsBinary,
            streamDirectly: variantStreamed,
            finalUrl: variantFinalUrl
        } = await fetchContentWithType(bestVariantUrl);

        if (variantIsBinary || variantStreamed || typeof variantContent !== 'string' || !isM3u8Payload(variantContent)) {
            await variantContent?.cancel?.().catch(() => {});
            logDebug(`获取到的子列表 ${variantFinalUrl} 不是有效的 M3U8 内容 (类型: ${variantContentType})。`);
            const err = new Error('上游返回的子播放列表不是有效的 M3U8 内容');
            err.status = 502;
            throw err;
        }

        const variantCacheControl = variantResponseHeaders?.get?.('cache-control') || '';
        const combinedCacheControl = pickStricterCacheControl(upstreamCacheControl, variantCacheControl);
        const processedVariant = await processM3u8Content(
            variantFinalUrl,
            variantContent,
            recursionDepth + 1,
            env,
            combinedCacheControl
        );

        const variantKvTtl = resolveKvCacheTtl(variantCacheControl, { maxTtl: M3U8_CACHE_TTL, minTtl: MIN_CACHE_TTL });
        if (
            kvNamespace &&
            !isUncacheableInKv(variantResponseHeaders, variantContentType, variantFinalUrl) &&
            variantKvTtl >= MIN_CACHE_TTL &&
            isWithinKvLimit(processedVariant.content)
        ) {
            scheduleCacheWrite(
                kvNamespace.put(cacheKey, processedVariant.content, { expirationTtl: variantKvTtl }),
                cacheKey
            );
            logDebug(`已将处理后的子列表写入缓存: ${bestVariantUrl}`);
        }

        return processedVariant;
    }

    try {
        const targetUrl = getTargetUrlFromPath(url.pathname);

        if (!targetUrl) {
            logDebug(`无效的代理请求路径: ${url.pathname}`);
            return createResponse('无效的代理请求。路径应为 /proxy/<经过编码的URL>', 400, { 'Cache-Control': 'no-store' });
        }

        if (isBlockedTargetUrl(targetUrl)) {
            return createResponse('禁止访问私有或本地网络地址', 403, { 'Cache-Control': 'no-store' });
        }

        // 测速探针最多读取 2 MiB，不进入常规缓存，流式硬限字节数透传上游响应。
        if (url.searchParams.get('probe') === '1') {
            const range = request.headers.get('Range') || '';
            const rangeEnd = /^bytes=0-(\d+)$/.exec(range);
            if (!rangeEnd || Number(rangeEnd[1]) >= PROBE_MAX_BYTES) {
                return createResponse('无效的测速范围', 400, { 'Cache-Control': 'no-store' });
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
                return createResponse('上游资源请求失败', 502, { 'Cache-Control': 'no-store' });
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
                        const processedM3u8 = await processM3u8Content(cachedFinalUrl, content, 0, env, cachedCacheControl);
                        return createM3u8Response(processedM3u8.content, processedM3u8.cacheControl, cachedFinalUrl);
                    }
                    const cachedHeaders = new Headers(headers);
                    cachedHeaders.delete('content-encoding');
                    cachedHeaders.delete('content-length');
                    if (cachedCacheControl) {
                        cachedHeaders.set('Cache-Control', cachedCacheControl);
                    } else {
                        cachedHeaders.delete('Cache-Control');
                    }
                    return createResponse(content, 200, cachedHeaders, { finalUrl: cachedFinalUrl });
                }
            }
        }

        const { content, contentType, responseHeaders, isBinary, streamDirectly, status, finalUrl } = await fetchContentWithType(targetUrl, rangeHeader, isHead ? 'HEAD' : 'GET');
        const upstreamCacheControl = responseHeaders.get('cache-control') || '';

        const textM3u8Candidate = !isHead && !isBinary && !streamDirectly && !rangeHeader;
        const payloadIsM3u8 = textM3u8Candidate && isM3u8Payload(content);
        if (textM3u8Candidate && isM3u8ContentType(contentType) && !payloadIsM3u8) {
            logDebug(`上游声明为 M3U8 但内容非 #EXTM3U: ${finalUrl}`);
            return createResponse('上游资源请求失败', 502, { 'Cache-Control': 'no-store' });
        }

        const kvMaxTtl = payloadIsM3u8 ? M3U8_CACHE_TTL : CACHE_TTL;
        const kvTtl = resolveKvCacheTtl(upstreamCacheControl, { maxTtl: kvMaxTtl, minTtl: MIN_CACHE_TTL });
        if (
            !isHead &&
            !rangeHeader &&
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
            const processedM3u8 = await processM3u8Content(finalUrl, content, 0, env, upstreamCacheControl);
            return createM3u8Response(processedM3u8.content, processedM3u8.cacheControl, finalUrl);
        }

        logDebug(`内容不是 M3U8 (类型: ${contentType})，直接返回: ${finalUrl}`);
        const finalHeaders = new Headers(responseHeaders);
        const hasEncoding = finalHeaders.has('content-encoding');
        finalHeaders.delete('Content-Encoding');
        if (!streamDirectly || hasEncoding || isNullBodyStatus(status)) {
            finalHeaders.delete('Content-Length');
        }
        return createResponse(content, status, finalHeaders, { finalUrl, range: Boolean(rangeHeader) });
    } catch (error) {
        if (error?.status === 403) {
            return createResponse('禁止访问私有或本地网络地址', 403, { 'Cache-Control': 'no-store' });
        }
        if (error?.status === 413) {
            return createResponse('响应内容超过大小限制', 413, { 'Cache-Control': 'no-store' });
        }
        if (error?.status === 502) {
            logDebug(`代理上游请求失败: ${error.message}`);
            return createResponse('上游资源请求失败', 502, { 'Cache-Control': 'no-store' });
        }
        logDebug(`处理代理请求时发生严重错误: ${error.message}`);
        return createResponse('代理处理错误', 500, { 'Cache-Control': 'no-store' });
    }
}
