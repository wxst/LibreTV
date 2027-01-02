// 下载本集（电脑版）：把 m3u8 的分片下载回来拼成一个文件，广告分片照样去掉。
// TS 分片用 mux.js 转成 MP4，fMP4 分片直接拼接，AES-128 加密的分片先解密。
// Chrome / Edge 边下边写进用户选的文件；其他浏览器先在内存里攒齐再保存。
(() => {
    const CONCURRENCY = 4;
    const RETRIES = 3;
    const AHEAD = 24; // segments downloaded ahead of the writer at most
    const MAX_BUFFERED_BYTES = 48 * 1024 * 1024; // byte cap for decrypted lookahead buffer (~48 MB)
    const SEGMENT_TIMEOUT_MS = 15000;
    const REMUX_PROBE_SEGMENTS = 3;
    const MUX_SCRIPT = 'libs/mux-mp4.min.js';
    const mapKeys = new WeakMap();

    const isM3u8 = url => window.PlayerUrlUtils.isM3u8Url(url);

    const DIRECT_MEDIA_MIME = {
        '.mp4': 'video/mp4',
        '.m4v': 'video/mp4',
        '.mkv': 'video/x-matroska',
        '.webm': 'video/webm',
        '.mov': 'video/quicktime',
        '.avi': 'video/x-msvideo',
        '.flv': 'video/x-flv',
        '.ts': 'video/mp2t',
        '.ogv': 'video/ogg',
        '.wmv': 'video/x-ms-wmv',
        '.mpg': 'video/mpeg',
        '.mpeg': 'video/mpeg'
    };

    function detectDirectMediaType(rawUrl, fallbackFormat = 'mp4') {
        const fallbackExt = fallbackFormat === 'ts' ? '.ts' : '.mp4';
        const proxied = parseProxyUrl(rawUrl);
        const candidate = proxied ? proxied.targetUrl : String(rawUrl || '').trim();
        let pathname = candidate;
        try {
            pathname = new URL(candidate, getBaseOrigin() || 'http://libretv.local').pathname;
        } catch {
            pathname = candidate.split(/[?#]/)[0];
        }
        const match = pathname.match(/(\.[a-z0-9]{2,5})$/i);
        const ext = match ? match[1].toLowerCase() : '';
        if (ext && Object.prototype.hasOwnProperty.call(DIRECT_MEDIA_MIME, ext)) {
            return { extension: ext, mime: DIRECT_MEDIA_MIME[ext] };
        }
        return { extension: fallbackExt, mime: DIRECT_MEDIA_MIME[fallbackExt] };
    }

    function getBaseOrigin() {
        const raw = (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null')
            ? window.location.origin
            : (typeof location !== 'undefined' && location?.origin && location.origin !== 'null'
                ? location.origin
                : '');
        if (!raw) return '';
        try {
            const parsed = new URL(raw);
            return (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.origin : '';
        } catch {
            return '';
        }
    }

    function parseProxyUrl(rawUrl) {
        const raw = String(rawUrl || '').trim();
        if (!raw) return null;
        const origin = getBaseOrigin();
        if (typeof window !== 'undefined' && typeof window.SourceUtils?.parseProxyUrl === 'function') {
            const result = window.SourceUtils.parseProxyUrl(raw, origin);
            if (!result || !/^https?:\/\//i.test(String(result.targetUrl || ''))) return null;
            if (origin && result.proxyUrl) {
                try {
                    if (new URL(result.proxyUrl, origin).origin !== origin) return null;
                } catch {
                    return null;
                }
            }
            return result;
        }
        // Standalone VM fallback when loaded without js/config.js.
        if (!origin && /^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(raw)) return null;
        const parseBase = origin || 'http://libretv.local';
        let parsed;
        try {
            parsed = new URL(raw, parseBase);
        } catch {
            return null;
        }
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin !== parseBase) return null;
        if (!parsed.pathname.startsWith('/proxy/')) return null;
        const encoded = parsed.pathname.slice('/proxy/'.length);
        if (!encoded) return null;
        try {
            const targetUrl = decodeURIComponent(encoded);
            if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return null;
            return { proxyUrl: origin ? parsed.href : (parsed.pathname + parsed.search + parsed.hash), targetUrl, search: parsed.search, hash: parsed.hash };
        } catch {
            return null;
        }
    }

    function isSameOriginAuthUrl(rawUrl) {
        const origin = getBaseOrigin();
        if (typeof window !== 'undefined' && typeof window.SourceUtils?.isSameOriginAuthUrl === 'function') {
            return window.SourceUtils.isSameOriginAuthUrl(rawUrl, origin);
        }
        // Standalone VM fallback when loaded without js/config.js.
        const value = String(rawUrl || '').trim();
        if (!value || !origin) return false;
        try {
            const parsed = new URL(value, origin);
            if (parsed.origin !== origin || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return false;
            return parsed.pathname.startsWith('/proxy/') || parsed.pathname === '/proxy'
                || parsed.pathname.startsWith('/api/') || parsed.pathname === '/api';
        } catch {
            return false;
        }
    }

    function resolveUrl(uri, base) {
        const rawUri = String(uri || '').trim();
        if (!rawUri) return '';
        const rawBase = String(base || '').trim();
        const origin = getBaseOrigin();
        const rawProxyPath = typeof window !== 'undefined' && typeof window.SourceUtils?.resolveAppPath === 'function'
            ? window.SourceUtils.resolveAppPath('proxy/')
            : '/proxy/';
        const proxyPath = rawProxyPath.endsWith('/') ? rawProxyPath : `${rawProxyPath}/`;
        const proxyPrefix = origin ? `${origin}${proxyPath}` : proxyPath;

        // Already a same-origin /proxy/... URL: normalize against origin and never double-wrap.
        const proxiedUri = parseProxyUrl(rawUri);
        if (proxiedUri) {
            return origin ? new URL(rawUri, origin).href : (proxiedUri.proxyUrl || rawUri);
        }

        // If the playlist base is proxied, unwrap the upstream URL to resolve relative URIs, then re-wrap.
        const proxiedBase = parseProxyUrl(rawBase);
        if (proxiedBase) {
            try {
                const resolved = new URL(rawUri, proxiedBase.targetUrl);
                if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
                    return `${proxyPrefix}${encodeURIComponent(resolved.href)}`;
                }
                return resolved.href;
            } catch {
                return rawUri;
            }
        }

        try {
            const resolvedBase = origin && rawBase ? new URL(rawBase, origin).href : rawBase;
            return new URL(rawUri, resolvedBase).href;
        } catch {
            return rawUri;
        }
    }

    // KEY="value",OTHER=1 → { KEY: 'value', OTHER: '1' }
    function parseAttributes(text) {
        const result = {};
        for (const match of String(text || '').matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) result[match[1]] = match[2].replace(/^"|"$/g, '');
        return result;
    }

    function parseByteRange(value, previousEnd = 0) {
        const match = String(value || '').match(/^(\d+)(?:@(\d+))?$/);
        if (!match) return null;
        const length = Number(match[1]);
        if (!Number.isFinite(length) || length <= 0) return null;
        const start = match[2] !== undefined ? Number(match[2]) : previousEnd;
        if (!Number.isFinite(start) || start < 0) return null;
        return { start, end: start + length - 1 };
    }

    function parsePlaylist(text, baseUrl) {
        const lines = String(text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        const variants = [];
        const segments = [];
        let mediaSequence = 0;
        let key = null;
        let map = null;
        let duration = 0;
        let discontinuity = false;
        let byterangeSpec = null;
        let rangeEnd = 0;
        let lastRangeUrl = '';
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (line.startsWith('#EXT-X-STREAM-INF:')) {
                const attributes = parseAttributes(line.slice(18));
                const uri = lines.slice(i + 1).find(next => !next.startsWith('#'));
                if (uri) variants.push({ url: resolveUrl(uri, baseUrl), bandwidth: Number(attributes.BANDWIDTH) || 0, resolution: attributes.RESOLUTION || '' });
            } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
                mediaSequence = Number(line.slice(22)) || 0;
            } else if (line.startsWith('#EXT-X-KEY:')) {
                const attributes = parseAttributes(line.slice(11));
                if (!attributes.METHOD || attributes.METHOD === 'NONE') {
                    key = null;
                } else {
                    const rawUri = String(attributes.URI || '').trim();
                    if (!rawUri) throw new Error('播放列表密钥缺少有效的 URI');
                    key = { method: attributes.METHOD, uri: resolveUrl(rawUri, baseUrl), iv: attributes.IV || '' };
                }
            } else if (line.startsWith('#EXT-X-MAP:')) {
                const attributes = parseAttributes(line.slice(11));
                const rawUri = String(attributes.URI || '').trim();
                if (!rawUri) throw new Error('播放列表初始化分片缺少有效的 URI');
                map = { url: resolveUrl(rawUri, baseUrl), byterange: parseByteRange(attributes.BYTERANGE) };
                mapKeys.set(map, key);
            } else if (line.startsWith('#EXTINF:')) {
                duration = Number.parseFloat(line.slice(8)) || 0;
            } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
                byterangeSpec = line.slice(17);
            } else if (line === '#EXT-X-DISCONTINUITY') {
                discontinuity = true;
                rangeEnd = 0;
                lastRangeUrl = '';
            } else if (!line.startsWith('#')) {
                if (variants.length) continue;
                const url = resolveUrl(line, baseUrl);
                if (url !== lastRangeUrl) rangeEnd = 0;
                const byterange = byterangeSpec !== null ? parseByteRange(byterangeSpec, rangeEnd) : null;
                segments.push({ url, duration, key, map, discontinuity, byterange, sequence: mediaSequence + segments.length });
                if (byterange) {
                    rangeEnd = byterange.end + 1;
                    lastRangeUrl = url;
                } else {
                    rangeEnd = 0;
                    lastRangeUrl = '';
                }
                duration = 0;
                discontinuity = false;
                byterangeSpec = null;
            }
        }
        return { variants, segments };
    }

    function pickVariant(variants) {
        return [...variants].sort((a, b) => b.bandwidth - a.bandwidth)[0] || null;
    }

    // AES-128 IV: the playlist's IV, or the media sequence number as a 128-bit big-endian integer.
    function ivFor(key, sequence) {
        const iv = new Uint8Array(16);
        const hex = String(key?.iv || '').replace(/^0x/i, '');
        if (hex) {
            const padded = hex.padStart(32, '0').slice(-32);
            for (let i = 0; i < 16; i++) iv[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
        } else {
            new DataView(iv.buffer).setUint32(12, sequence >>> 0);
        }
        return iv;
    }

    function safeFileName(name) {
        return String(name || '视频').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || '视频';
    }

    function formatBytes(bytes) {
        const value = Number(bytes) || 0;
        if (value >= 1073741824) return `${(value / 1073741824).toFixed(2)} GB`;
        if (value >= 1048576) return `${(value / 1048576).toFixed(1)} MB`;
        return `${Math.max(0, Math.round(value / 1024))} KB`;
    }

    function formatDuration(seconds) {
        const value = Math.max(0, Math.round(Number(seconds) || 0));
        if (value >= 3600) return `${Math.floor(value / 3600)} 小时 ${Math.round(value % 3600 / 60)} 分`;
        if (value >= 60) return `${Math.round(value / 60)} 分钟`;
        return `${value} 秒`;
    }

    function loadScript(src) {
        if (window.muxjs?.Transmuxer) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = src;
            script.onload = () => resolve();
            script.onerror = () => {
                script.remove?.();
                reject(new Error('转换组件加载失败'));
            };
            document.head.appendChild(script);
        });
    }

    const sleep = (ms, signal) => new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason || new DOMException('已取消', 'AbortError'));
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason || new DOMException('已取消', 'AbortError'));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });

    function createRequestSignal(externalSignal, timeoutMs) {
        if (typeof window !== 'undefined' && typeof window.SourceUtils?.linkSignals === 'function') {
            const linked = window.SourceUtils.linkSignals(externalSignal ? [externalSignal] : [], timeoutMs);
            if (linked && (linked.signal || typeof linked.cleanup === 'function' || typeof linked.dispose === 'function')) {
                return {
                    signal: linked.signal,
                    timedOut: () => Boolean(linked.timedOut?.()),
                    cleanup: () => (linked.cleanup || linked.dispose)?.()
                };
            }
        }
        // Standalone fallback when loaded without js/config.js.
        if (typeof AbortController !== 'function') {
            return { signal: externalSignal, timedOut: () => false, cleanup: () => {} };
        }
        const controller = new AbortController();
        let timedOut = false;
        let timer = null;
        const cleanup = () => {
            if (timer !== null && typeof clearTimeout === 'function') {
                clearTimeout(timer);
                timer = null;
            }
            externalSignal?.removeEventListener?.('abort', onAbort);
        };
        const onAbort = () => {
            cleanup();
            controller.abort(externalSignal?.reason);
        };
        if (externalSignal?.aborted) {
            onAbort();
        } else {
            externalSignal?.addEventListener?.('abort', onAbort, { once: true });
            if (Number.isFinite(timeoutMs) && timeoutMs > 0 && typeof setTimeout === 'function') {
                timer = setTimeout(() => {
                    timer = null;
                    if (controller.signal.aborted) return;
                    timedOut = true;
                    cleanup();
                    const err = typeof DOMException === 'function'
                        ? new DOMException('请求超时', 'TimeoutError')
                        : Object.assign(new Error('请求超时'), { name: 'TimeoutError' });
                    controller.abort(err);
                }, timeoutMs);
            }
        }
        return { signal: controller.signal, timedOut: () => timedOut, cleanup };
    }

    async function fetchBytes(url, signal, range = null) {
        let lastError;
        for (let attempt = 0; attempt <= RETRIES; attempt++) {
            if (signal?.aborted) throw signal.reason || new DOMException('已取消', 'AbortError');
            const requestSignal = createRequestSignal(signal, SEGMENT_TIMEOUT_MS);
            try {
                const response = await fetch(url, {
                    signal: requestSignal.signal,
                    headers: range ? { Range: `bytes=${range.start}-${range.end}` } : undefined
                });
                if (!response.ok) {
                    await response.body?.cancel?.().catch(() => {});
                    if (response.status === 401 && isSameOriginAuthUrl(response.url || url)) window.handleAuthExpired?.();
                    const error = new Error(`HTTP ${response.status}`);
                    if (response.status === 401 || response.status === 403 || response.status === 404) {
                        error.noRetry = true;
                    }
                    throw error;
                }
                if (range) {
                    if (!Number.isFinite(range.start) || !Number.isFinite(range.end) || range.start < 0 || range.end < range.start) {
                        await response.body?.cancel?.().catch(() => {});
                        const error = new Error('分片范围参数无效');
                        error.noRetry = true;
                        throw error;
                    }
                    if (response.status !== 206) {
                        await response.body?.cancel?.().catch(() => {});
                        const error = new Error(`服务器不支持分片范围请求 (HTTP ${response.status})`);
                        error.noRetry = true;
                        throw error;
                    }
                    const contentRange = response.headers?.get?.('content-range') || response.headers?.get?.('Content-Range') || '';
                    if (contentRange) {
                        const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange.trim());
                        if (!match || Number(match[1]) !== range.start || Number(match[2]) !== range.end) {
                            await response.body?.cancel?.().catch(() => {});
                            const error = new Error(`服务器返回了异常的范围响应 (${contentRange})`);
                            error.noRetry = true;
                            throw error;
                        }
                    }
                }
                const data = new Uint8Array(await response.arrayBuffer());
                if (range) {
                    const expectedLength = range.end - range.start + 1;
                    if (data.byteLength !== expectedLength) {
                        throw new Error(`分片范围字节长度不匹配 (期望 ${expectedLength}，实际 ${data.byteLength})`);
                    }
                }
                return data;
            } catch (error) {
                if (signal?.aborted || error?.noRetry) throw error;
                lastError = requestSignal.timedOut()
                    ? new Error(`请求超时 (${Math.round(SEGMENT_TIMEOUT_MS / 1000)}s)`)
                    : error;
                if (attempt < RETRIES) await sleep(800 * 2 ** attempt, signal);
            } finally {
                requestSignal.cleanup();
            }
        }
        throw lastError;
    }

    async function fetchText(url, signal) {
        return new TextDecoder().decode(await fetchBytes(url, signal));
    }

    // Media playlist for a URL: a master playlist resolves to its best variant; ads are removed like during playback.
    async function loadMediaPlaylist(url, { signal, filterAds }) {
        let playlistUrl = url;
        let text = await fetchText(url, signal);
        const master = parsePlaylist(text, url);
        if (master.variants.length) {
            playlistUrl = pickVariant(master.variants).url;
            text = await fetchText(playlistUrl, signal);
        }
        if (filterAds) text = window.HlsAdFilter?.filterPlaylist(text, playlistUrl)?.content || text;
        const { segments } = parsePlaylist(text, playlistUrl);
        if (!segments.length) throw new Error('没有找到可下载的分片');
        return segments;
    }

    async function openWriter(fileName, mime, extension) {
        if (typeof window.showSaveFilePicker === 'function') {
            const handle = await window.showSaveFilePicker({ suggestedName: fileName, types: [{ description: '视频文件', accept: { [mime]: [extension] } }] });
            const stream = await handle.createWritable();
            return { streamed: true, write: chunk => stream.write(chunk), close: () => stream.close(), abort: () => stream.abort().catch(() => {}) };
        }
        const parts = [];
        let outName = fileName;
        let outMime = mime;
        return {
            streamed: false,
            setFileInfo(nextName, nextMime) {
                if (nextName) outName = nextName;
                if (nextMime) outMime = nextMime;
            },
            write: chunk => { parts.push(chunk); },
            close: () => {
                const link = document.createElement('a');
                link.href = URL.createObjectURL(new Blob(parts, { type: outMime }));
                link.download = outName;
                document.body.appendChild(link);
                link.click();
                parts.length = 0;
                setTimeout(() => { link.remove(); URL.revokeObjectURL(link.href); }, 60000);
            },
            abort: () => { parts.length = 0; }
        };
    }

    // TS → fragmented MP4. Timestamps restart at discontinuities (ad boundaries, joined parts); mux.js only
    // takes a start time when it first sees a track, so each run after a discontinuity gets a fresh
    // transmuxer started at its playlist time. The first init segment describes the whole file.
    function createRemuxer() {
        let transmuxer = null;
        let output = [];
        let initWritten = false;
        let produced = false;
        const open = startSeconds => {
            transmuxer = new window.muxjs.Transmuxer({ keepOriginalTimestamps: false, baseMediaDecodeTime: Math.round(startSeconds * 90000) });
            transmuxer.on('data', segment => {
                produced = true;
                if (!initWritten) { output.push(new Uint8Array(segment.initSegment)); initWritten = true; }
                output.push(new Uint8Array(segment.data));
            });
        };
        return {
            convert(bytes, { restartAt = null } = {}) {
                if (!transmuxer || restartAt !== null) open(restartAt || 0);
                transmuxer.push(bytes);
                transmuxer.flush();
                const chunks = output;
                output = [];
                return chunks;
            },
            get started() { return produced; }
        };
    }

    // One download of one episode. Calls onProgress({ done, total, bytes, speed, eta }) while running.
    function createJob({ url, fileName, filterAds = true, format = 'mp4', maxBufferedBytes = MAX_BUFFERED_BYTES, onProgress = () => {} }) {
        const controller = new AbortController();
        const signal = controller.signal;
        const keys = new Map();
        let writer = null;
        let activeWriting = Promise.resolve();

        async function decrypt(bytes, segment) {
            if (!segment.key) return bytes;
            if (segment.key.method !== 'AES-128') throw new Error(`不支持的加密方式：${segment.key.method}`);
            if (!keys.has(segment.key.uri)) {
                const keyUri = segment.key.uri;
                const promise = fetchBytes(keyUri, signal)
                    .then(raw => crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt']))
                    .catch(error => {
                        if (keys.get(keyUri) === promise) keys.delete(keyUri);
                        throw error;
                    });
                keys.set(keyUri, promise);
            }
            const key = await keys.get(segment.key.uri);
            return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(segment.key, segment.sequence) }, key, bytes));
        }

        async function run() {
            const isPlaylist = isM3u8(url);
            const mediaType = isPlaylist
                ? { extension: format === 'ts' ? '.ts' : '.mp4', mime: format === 'ts' ? 'video/mp2t' : 'video/mp4' }
                : detectDirectMediaType(url, format);
            const extension = mediaType.extension;
            let name = `${safeFileName(fileName)}${extension}`;
            if (!isPlaylist && typeof window.showSaveFilePicker !== 'function') {
                // Direct anchor download avoids buffering a whole video file into RAM.
                let crossOrigin = false;
                try {
                    const origin = getBaseOrigin();
                    crossOrigin = Boolean(origin && new URL(url, origin).origin !== origin);
                } catch {
                    crossOrigin = false;
                }
                const link = document.createElement('a');
                link.href = url;
                link.download = name;
                link.target = '_blank';
                link.rel = 'noopener noreferrer';
                document.body.appendChild(link);
                link.click();
                link.remove();
                return { name, bytes: 0, streamed: false, direct: true, crossOrigin };
            }
            // The save dialog must open while the click still counts as a user action.
            writer = await openWriter(name, mediaType.mime, extension);
            const started = Date.now();
            let bytes = 0;
            const report = (done, total, fraction) => {
                const elapsed = Math.max(0.5, (Date.now() - started) / 1000);
                const speed = bytes / elapsed;
                onProgress({ done, total, bytes, speed, eta: fraction > 0 ? elapsed * (1 - fraction) / fraction : 0, fraction });
            };

            if (!isPlaylist) {
                // A plain video file: connect with timeout/retries, then stream with idle read timeout and safe cancel.
                let response = null;
                let lastError;
                for (let attempt = 0; attempt <= RETRIES; attempt++) {
                    if (signal?.aborted) throw signal.reason || new DOMException('已取消', 'AbortError');
                    const requestSignal = createRequestSignal(signal, SEGMENT_TIMEOUT_MS);
                    try {
                        const res = await fetch(url, { signal: requestSignal.signal });
                        if (!res.ok || !res.body) {
                            if (res.status === 401 && isSameOriginAuthUrl(res.url || url)) window.handleAuthExpired?.();
                            await res.body?.cancel?.().catch(() => {});
                            const err = new Error(`HTTP ${res.status}`);
                            if (res.status === 401 || res.status === 403 || res.status === 404) err.noRetry = true;
                            throw err;
                        }
                        response = res;
                        break;
                    } catch (error) {
                        if (signal?.aborted || error?.noRetry) throw error;
                        lastError = requestSignal.timedOut()
                            ? new Error(`请求超时 (${Math.round(SEGMENT_TIMEOUT_MS / 1000)}s)`)
                            : error;
                        if (attempt < RETRIES) await sleep(800 * 2 ** attempt, signal);
                    } finally {
                        requestSignal.cleanup();
                    }
                }
                if (!response) throw lastError || new Error('下载请求失败');
                const total = Number(response.headers?.get?.('content-length')) || 0;
                const reader = response.body.getReader();
                const readWithIdleTimeout = () => {
                    if (signal?.aborted) {
                        return Promise.reject(signal.reason || new DOMException('已取消', 'AbortError'));
                    }
                    if (typeof setTimeout !== 'function') return reader.read();
                    return new Promise((resolve, reject) => {
                        let settled = false;
                        const finish = (fn, value) => {
                            if (settled) return;
                            settled = true;
                            if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
                            signal?.removeEventListener?.('abort', onAbort);
                            fn(value);
                        };
                        const onAbort = () => finish(reject, signal.reason || new DOMException('已取消', 'AbortError'));
                        const timer = setTimeout(() => {
                            finish(reject, new Error(`请求超时 (${Math.round(SEGMENT_TIMEOUT_MS / 1000)}s)`));
                        }, SEGMENT_TIMEOUT_MS);
                        signal?.addEventListener?.('abort', onAbort, { once: true });
                        Promise.resolve().then(() => reader.read()).then(
                            chunk => finish(resolve, chunk),
                            error => finish(reject, error)
                        );
                    });
                };
                try {
                    for (;;) {
                        const { done, value } = await readWithIdleTimeout();
                        if (done) break;
                        if (signal?.aborted) throw signal.reason || new DOMException('已取消', 'AbortError');
                        activeWriting = Promise.resolve().then(() => writer.write(value));
                        await activeWriting;
                        bytes += value.byteLength;
                        report(0, 0, total ? bytes / total : 0);
                    }
                } finally {
                    await reader.cancel().catch(() => {});
                }
                if (signal?.aborted) throw signal.reason || new DOMException('已取消', 'AbortError');
                await writer.close();
                return { name, bytes, streamed: writer.streamed };
            }

            const segments = await loadMediaPlaylist(url, { signal, filterAds });
            if (segments.some(segment => segment.key && segment.key.method !== 'AES-128')) throw new Error('这个视频使用了不支持的加密方式');
            const fmp4 = segments.some(segment => Boolean(segment.map));
            if (fmp4 && format === 'ts') {
                const mp4Name = `${safeFileName(fileName)}.mp4`;
                if (writer.streamed) {
                    throw Object.assign(new Error('该视频为 fMP4 分片，请改存为 MP4'), { canSaveAsMp4: true });
                }
                name = mp4Name;
                writer.setFileInfo?.(mp4Name, 'video/mp4');
            }
            const remux = !fmp4 && format === 'mp4';
            if (remux) await loadScript(MUX_SCRIPT);
            const remuxer = remux ? createRemuxer() : null;
            const totalSeconds = segments.reduce((sum, segment) => sum + segment.duration, 0) || segments.length;
            const startTimes = [];
            segments.reduce((time, segment, index) => { startTimes[index] = time; return time + segment.duration; }, 0);

            const maps = new Map();
            const mapKeyOf = segment => (segment.map && mapKeys.has(segment.map) ? mapKeys.get(segment.map) : segment.key) || null;
            const mapIdOf = segment => {
                if (!segment.map) return '';
                const range = segment.map.byterange ? `${segment.map.byterange.start}-${segment.map.byterange.end}` : '';
                const mKey = mapKeyOf(segment);
                return `${segment.map.url}|${range}|${mKey?.uri || ''}|${mKey?.iv || ''}`;
            };
            const fetchMap = segment => {
                const id = mapIdOf(segment);
                if (!id) return Promise.resolve(null);
                if (!maps.has(id)) {
                    const mKey = mapKeyOf(segment);
                    const promise = fetchBytes(segment.map.url, signal, segment.map.byterange)
                        .then(raw => decrypt(raw, { ...segment, key: mKey }))
                        .then(data => {
                            bytes += data.byteLength;
                            return data;
                        });
                    maps.set(id, promise);
                }
                return maps.get(id);
            };
            let writtenMapId = '';

            const ready = new Map();
            let bufferedBytes = 0;
            let nextFetch = 0;
            let nextWrite = 0;
            let doneSeconds = 0;
            let writing = Promise.resolve();
            const waiting = [];
            const wakeFetchers = () => waiting.splice(0).forEach(resolve => resolve());

            const writeReady = () => {
                writing = writing.then(async () => {
                    while (ready.has(nextWrite)) {
                        if (signal.aborted) break;
                        const data = ready.get(nextWrite);
                        ready.delete(nextWrite);
                        bufferedBytes = Math.max(0, bufferedBytes - (data?.byteLength || 0));
                        const segment = segments[nextWrite];
                        if (remuxer) {
                            const restartAt = nextWrite === 0 || segment.discontinuity ? startTimes[nextWrite] : null;
                            const chunks = remuxer.convert(data, { restartAt });
                            // Wait through the first few segments (or end of playlist) before concluding mux.js cannot read this stream (e.g. H.265).
                            const isProbeEnd = nextWrite >= REMUX_PROBE_SEGMENTS - 1 || nextWrite >= segments.length - 1;
                            if (!remuxer.started && isProbeEnd) throw Object.assign(new Error('这个视频的编码无法转成 MP4'), { canSaveAsTs: true });
                            for (const chunk of chunks) {
                                if (signal.aborted) break;
                                await writer.write(chunk);
                            }
                        } else {
                            if (segment.map) {
                                const currentMapId = mapIdOf(segment);
                                if (currentMapId && currentMapId !== writtenMapId) {
                                    const initData = await fetchMap(segment);
                                    if (signal.aborted) break;
                                    await writer.write(initData);
                                    writtenMapId = currentMapId;
                                }
                            }
                            if (signal.aborted) break;
                            await writer.write(data);
                        }
                        if (signal.aborted) break;
                        doneSeconds += segment.duration || 1;
                        nextWrite++;
                        report(nextWrite, segments.length, doneSeconds / totalSeconds);
                    }
                    wakeFetchers();
                });
                activeWriting = writing;
                return writing;
            };

            const fetcher = async () => {
                while (nextFetch < segments.length) {
                    if (signal.aborted) throw signal.reason || new DOMException('已取消', 'AbortError');
                    if (nextFetch > nextWrite && (nextFetch - nextWrite > AHEAD || bufferedBytes >= maxBufferedBytes)) {
                        await new Promise(resolve => {
                            if (signal.aborted) { resolve(); return; }
                            waiting.push(resolve);
                        });
                        continue;
                    }
                    const index = nextFetch++;
                    const segment = segments[index];
                    const data = await decrypt(await fetchBytes(segment.url, signal, segment.byterange), segment);
                    bytes += data.byteLength;
                    bufferedBytes += data.byteLength;
                    ready.set(index, data);
                    await writeReady();
                }
            };
            signal.addEventListener('abort', wakeFetchers, { once: true });
            try {
                await Promise.all(Array.from({ length: CONCURRENCY }, fetcher));
                await writing;
            } finally {
                signal.removeEventListener('abort', wakeFetchers);
                wakeFetchers();
            }
            await writer.close();
            return { name, bytes, streamed: writer.streamed, segments: segments.length };
        }

        const promise = run().catch(async error => {
            controller.abort();
            await activeWriting.catch(() => {});
            await Promise.resolve(writer?.abort?.()).catch(() => {});
            throw error;
        });
        return { promise, cancel: () => controller.abort(new DOMException('已取消', 'AbortError')) };
    }

    // ---- 下载面板（页面右下角）----
    let panel = null;
    let job = null;
    let cancelling = false;
    let cancelConfirmTimer = null;
    let awaitingCancelConfirm = false;
    let lastProgressView = null;

    function clearCancelConfirmTimer() {
        if (cancelConfirmTimer !== null && typeof clearTimeout === 'function') {
            clearTimeout(cancelConfirmTimer);
            cancelConfirmTimer = null;
        }
    }

    function runningActions() {
        return awaitingCancelConfirm
            ? [['继续下载', resetCancelConfirm], ['确认取消？', confirmCancelDownload, true]]
            : [['取消', requestCancelConfirm]];
    }

    function resetCancelConfirm() {
        clearCancelConfirmTimer();
        awaitingCancelConfirm = false;
        if (!job || !panel) return;
        setPanel({
            fraction: lastProgressView?.fraction ?? 0,
            text: lastProgressView?.text || '正在准备…',
            actions: runningActions()
        });
    }

    function confirmCancelDownload() {
        clearCancelConfirmTimer();
        awaitingCancelConfirm = false;
        if (!job || cancelling) {
            if (panel) panel.hidden = true;
            return;
        }
        cancelling = true;
        job.cancel();
        if (panel) panel.hidden = true;
    }

    function requestCancelConfirm() {
        if (!job) {
            if (panel) panel.hidden = true;
            return;
        }
        if (awaitingCancelConfirm) {
            confirmCancelDownload();
            return;
        }
        awaitingCancelConfirm = true;
        setPanel({
            fraction: lastProgressView?.fraction ?? 0,
            text: lastProgressView?.text || '正在准备…',
            actions: runningActions()
        });
        clearCancelConfirmTimer();
        if (typeof setTimeout === 'function') {
            cancelConfirmTimer = setTimeout(() => {
                cancelConfirmTimer = null;
                resetCancelConfirm();
            }, 4000);
        }
    }

    function ensurePanel() {
        if (panel) return panel;
        panel = document.createElement('section');
        panel.className = 'download-panel';
        panel.hidden = true;
        panel.setAttribute('role', 'status');
        panel.innerHTML = `
            <div class="download-panel-head"><strong class="download-panel-title"></strong>
                <button type="button" class="download-panel-close" aria-label="关闭">✕</button></div>
            <div class="download-panel-bar"><span></span></div>
            <p class="download-panel-text"></p>
            <div class="download-panel-actions"></div>`;
        document.body.appendChild(panel);
        panel.querySelector('.download-panel-close').onclick = () => {
            if (job) {
                requestCancelConfirm();
                return;
            }
            panel.hidden = true;
        };
        return panel;
    }

    function setPanel({ title, fraction = null, text = '', actions = [] }) {
        const root = ensurePanel();
        root.hidden = false;
        if (title !== undefined) root.querySelector('.download-panel-title').textContent = title;
        const bar = root.querySelector('.download-panel-bar');
        bar.hidden = fraction === null;
        bar.firstElementChild.style.width = `${Math.round(Math.min(1, Math.max(0, fraction || 0)) * 1000) / 10}%`;
        root.querySelector('.download-panel-text').textContent = text;
        const actionBox = root.querySelector('.download-panel-actions');
        actionBox.replaceChildren(...actions.map(([label, onClick, primary]) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = primary ? 'download-panel-primary' : '';
            button.textContent = label;
            button.onclick = onClick;
            return button;
        }));
    }

    const warnBeforeLeaving = event => { event.preventDefault(); event.returnValue = ''; };

    function start({ url, fileName, filterAds = true, format = 'mp4' }) {
        if (cancelling) {
            window.showToast?.('上一项下载正在取消收尾，请稍候', 'info');
            return;
        }
        if (job) {
            ensurePanel().hidden = false;
            window.showToast?.('已有下载任务正在进行中，已为你展开进度面板', 'info');
            return;
        }
        if (!url) { window.showToast?.('没有可下载的视频地址', 'error'); return; }
        clearCancelConfirmTimer();
        awaitingCancelConfirm = false;
        cancelling = false;
        const needsMemoryBuffer = isM3u8(url) && typeof window.showSaveFilePicker !== 'function';
        const memoryHint = needsMemoryBuffer ? ' · 内存缓冲模式，大文件可能占用较多内存' : '';
        if (needsMemoryBuffer) {
            window.showToast?.('当前浏览器不支持边下边写，大文件将先缓存在内存中，请留意内存占用', 'warning');
        }
        const label = `下载：${fileName}`;
        lastProgressView = {
            fraction: 0,
            text: needsMemoryBuffer ? '正在准备…（大文件将先缓存在内存中，可能占用较多内存）' : '正在准备…'
        };
        setPanel({ title: label, fraction: 0, text: lastProgressView.text, actions: runningActions() });
        job = createJob({
            url, fileName, filterAds, format,
            onProgress: ({ done, total, bytes, speed, eta, fraction }) => {
                if (cancelling) return;
                const text = [`${Math.floor(fraction * 100)}%`, total ? `${done}/${total} 段` : '', formatBytes(bytes), `${formatBytes(speed)}/秒`, eta > 1 ? `剩余约 ${formatDuration(eta)}` : ''].filter(Boolean).join(' · ') + memoryHint;
                lastProgressView = { fraction, text };
                setPanel({ fraction, text, actions: runningActions() });
            }
        });
        window.addEventListener('beforeunload', warnBeforeLeaving);
        job.promise.then(result => {
            if (cancelling) {
                if (panel) panel.hidden = true;
                return;
            }
            const sizeText = result.bytes ? `（${formatBytes(result.bytes)}）` : '';
            const statusText = result.direct
                ? (result.crossOrigin
                    ? '已在新窗口打开，可右键或使用播放器菜单另存为'
                    : '已交给浏览器直接下载，请在下载列表中查看')
                : result.streamed
                    ? '已保存到你选择的位置'
                    : '已交给浏览器保存，请在下载列表中查看';
            setPanel({
                title: '下载完成', fraction: 1,
                text: `${result.name}${sizeText}${statusText}`,
                actions: [['关闭', () => { panel.hidden = true; }, true]]
            });
        }).catch(error => {
            if (error?.name === 'AbortError' || cancelling) {
                // Closing the save dialog also lands here: nothing to report.
                if (panel) panel.hidden = true;
                return;
            }
            const actions = [['重试', () => start({ url, fileName, filterAds, format }), true], ['关闭', () => { panel.hidden = true; }]];
            if (error?.canSaveAsTs) actions.unshift(['改存为 TS', () => start({ url, fileName, filterAds, format: 'ts' }), true]);
            if (error?.canSaveAsMp4) actions.unshift(['改存为 MP4', () => start({ url, fileName, filterAds, format: 'mp4' }), true]);
            setPanel({ title: '下载失败', fraction: null, text: `${error?.message || error}`, actions });
        }).finally(() => {
            clearCancelConfirmTimer();
            awaitingCancelConfirm = false;
            cancelling = false;
            lastProgressView = null;
            job = null;
            window.removeEventListener('beforeunload', warnBeforeLeaving);
        });
    }

    window.PlayerDownload = {
        start,
        get running() { return Boolean(job && !cancelling); },
        logic: { resolveUrl, loadScript, parsePlaylist, parseByteRange, pickVariant, ivFor, safeFileName, parseAttributes, formatBytes, formatDuration, createJob, createRemuxer, MAX_BUFFERED_BYTES }
    };
})();
