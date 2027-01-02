// 全局常量配置
// 保存原始 js-sha256 实现，避免后续被 password.js 的全局 sha256 声明覆盖
if (typeof window !== 'undefined' && typeof window._jsSha256 !== 'function' && typeof window.sha256 === 'function') {
    window._jsSha256 = window.sha256;
}

function getAppBasePath(loc) {
    let pathname = '';
    const extractPathname = target => {
        if (!target) return '';
        if (typeof target === 'string') {
            const raw = target.trim();
            if (!raw) return '';
            if (/^https?:\/\//i.test(raw)) {
                try {
                    return new URL(raw).pathname || '/';
                } catch {
                    return '';
                }
            }
            const clean = raw.split('#')[0].split('?')[0];
            if (!clean) return '';
            return clean.startsWith('/') ? clean : `/${clean}`;
        }
        if (typeof target === 'object') {
            if (typeof target.pathname === 'string' && target.pathname) {
                return target.pathname.startsWith('/') ? target.pathname : `/${target.pathname}`;
            }
            if (typeof target.href === 'string' && target.href) {
                return extractPathname(target.href);
            }
        }
        return '';
    };

    if (loc !== undefined && loc !== null) {
        pathname = extractPathname(loc);
    } else {
        const docBase = typeof document !== 'undefined' && typeof document.baseURI === 'string' && /^https?:\/\//i.test(document.baseURI)
            ? document.baseURI
            : '';
        const winLoc = typeof window !== 'undefined' ? window.location : null;
        const globalLoc = typeof location !== 'undefined' ? location : null;
        pathname = extractPathname(docBase || winLoc || globalLoc);
    }

    if (!pathname || pathname === '/') return '/';
    pathname = pathname.replace(/\/{2,}/g, '/');

    const searchIdx = pathname.indexOf('/s=');
    if (searchIdx >= 0) {
        const base = pathname.slice(0, searchIdx + 1);
        return base || '/';
    }

    const knownPageMatch = pathname.match(/^(.*)\/(?:index|player|watch|cast|about|diagnostics|offline)\.html$/i);
    if (knownPageMatch) {
        return `${knownPageMatch[1] || ''}/`;
    }

    const watchRouteMatch = pathname.match(/^(.*)\/watch\/?$/i);
    if (watchRouteMatch) {
        return `${watchRouteMatch[1] || ''}/`;
    }

    const knownSubdirMatch = pathname.match(/^(.*)\/(?:api|proxy|download|libs|image|css|js)(?:\/.*)?$/i);
    if (knownSubdirMatch) {
        return `${knownSubdirMatch[1] || ''}/`;
    }

    const htmlFileMatch = pathname.match(/^(.*)\/[^/]+\.html?$/i);
    if (htmlFileMatch) {
        return `${htmlFileMatch[1] || ''}/`;
    }

    return pathname.endsWith('/') ? pathname : `${pathname}/`;
}

function resolveAppPath(relPath = '', loc) {
    const base = getAppBasePath(loc);
    const rel = String(relPath ?? '').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    return rel ? `${base}${rel}` : base;
}

function isElementVisible(el) {
    if (!el || el.hidden) return false;
    const inlineDisplay = el.style?.display;
    if (inlineDisplay === 'none') return false;
    if (inlineDisplay) return true;
    return !el.classList?.contains?.('hidden');
}

const PROXY_URL = resolveAppPath('proxy/');    // 适用于 Cloudflare Pages、Node 和 Docker 部署（兼容子路径部署）
const SEARCH_HISTORY_KEY = 'videoSearchHistory';
const MAX_HISTORY_ITEMS = 5;

// 密码保护配置
// 注意：PASSWORD 或 PASSWORD_HASH 环境变量是必需的，所有部署都必须设置密码以确保安全
const PASSWORD_CONFIG = {
    localStorageKey: 'passwordVerified',  // 存储验证状态的键名（不保存密码或哈希）
    verificationTTL: 7 * 24 * 60 * 60 * 1000  // 验证有效期（7天，与会话 Cookie 一致）
};

// 网站信息配置
const SITE_CONFIG = {
    name: 'LibreTV',
    url: '',
    description: '免费在线视频搜索与观看平台',
    logo: 'image/logo.png',
    version: '1.10.15'
};

const DEFAULT_SELECTED_APIS = ['ysgc', 'ffzy', 'bfzy', 'jszy', 'wujin'];
const DEFAULT_API_MIGRATION_KEY = 'defaultApiMigrationVersion';
const DEFAULT_API_MIGRATION_VERSION = '20261031-sources-v4';

function escapeHtmlAttr(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

// 内联事件处理器（onclick="fn(...)"）里的参数必须先转成 JS 字面量再做属性转义，
// 否则片名里的单引号会截断代码，源站返回的恶意片名还能注入脚本。
function inlineJsArg(value) {
    return escapeHtmlAttr(JSON.stringify(String(value ?? '')));
}

function normalizeImageUrl(rawUrl, baseUrl = '') {
    const value = String(rawUrl || '').trim();
    if (!value) return '';

    if (value.startsWith('//')) {
        return `https:${value}`;
    }

    if (/^https?:\/\//i.test(value)) {
        return value;
    }

    if (baseUrl) {
        try {
            return new URL(value, baseUrl).toString();
        } catch (error) {
            console.warn('图片地址规范化失败:', value, error);
        }
    }

    return '';
}

function createImagePlaceholder(text = '无封面') {
    const safeText = escapeHtmlAttr(String(text || '无封面').slice(0, 12));
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450" viewBox="0 0 300 450"><rect width="300" height="450" fill="#111827"/><path d="M75 170h150v110H75z" fill="#1f2937" stroke="#4b5563" stroke-width="4"/><path d="m95 252 43-48 32 36 23-26 32 38" fill="none" stroke="#6b7280" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="197" cy="200" r="13" fill="#6b7280"/><text x="150" y="325" fill="#9ca3af" font-size="28" text-anchor="middle" font-family="Arial, sans-serif">${safeText}</text></svg>`;
    return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
}

function setImagePlaceholder(img, text = '无封面') {
    if (!img) return;
    img.onerror = null;
    img.src = createImagePlaceholder(text);
    if (img.dataset) img.dataset.isPlaceholder = 'true';
    img.setAttribute?.('data-is-placeholder', 'true');
    img.classList?.add('object-contain');
    img.classList?.remove('object-cover');
}

async function setImageProxyFallback(img, originalUrl, fallbackText = '无封面') {
    if (!img) return;

    const normalizedUrl = normalizeImageUrl(originalUrl);
    if (!normalizedUrl || img.dataset.proxyFallbackTried === 'true') {
        setImagePlaceholder(img, fallbackText);
        return;
    }

    img.dataset.proxyFallbackTried = 'true';

    try {
        img.src = PROXY_URL + encodeURIComponent(normalizedUrl);
    } catch (error) {
        console.warn('图片代理回退失败:', normalizedUrl, error);
        setImagePlaceholder(img, fallbackText);
    }
}

function getCustomApiInfo(customApiIndex) {
    try {
        const customAPIs = JSON.parse(localStorage.getItem('customAPIs') || '[]');
        return customAPIs[parseInt(customApiIndex, 10)] || null;
    } catch (error) {
        console.error('读取自定义API失败:', error);
        return null;
    }
}

// API站点配置
const API_SITES = {};
//ARCHIVE https://telegra.ph/APIs-08-12

// 定义合并方法
function extendAPISites(newSites) {
    Object.assign(API_SITES, newSites);
}

const PLAYABLE_MEDIA_URL_PATTERN = /^https?:\/\/.+\.(m3u8|mp4|webm|mov|m4v|ts)(\?.*)?$/i;
const PLAYABLE_IN_TEXT_PATTERN = /https?:\/\/[^#$\s]+?\.(?:m3u8|mp4|webm|mov|m4v)(?:\?[^#$\s]*)?(?=$|[#$\s])/i;

function getDetailApiParamsForSource(sourceCode, customApi, customDetail) {
    if (!sourceCode) return '';

    if (sourceCode === 'custom' && customApi) {
        let params = `&customApi=${encodeURIComponent(customApi)}&source=custom`;
        if (customDetail) params += `&customDetail=${encodeURIComponent(customDetail)}`;
        return params;
    }

    if (sourceCode.startsWith('custom_')) {
        const customIndex = sourceCode.replace('custom_', '');
        const info = customApi ? { url: customApi, detail: customDetail } : getCustomApiInfo(customIndex);
        if (!info || !info.url) return '';

        let params = `&customApi=${encodeURIComponent(info.url)}&source=custom`;
        if (info.detail) params += `&customDetail=${encodeURIComponent(info.detail)}`;
        return params;
    }

    return `&source=${encodeURIComponent(sourceCode)}`;
}

function readJsonStorage(key, fallback) {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
    } catch {
        return fallback;
    }
}

function writeJsonStorage(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // 忽略存储不可用或空间已满场景
    }
}

function getSelectedSourceIds(fallback = DEFAULT_SELECTED_APIS) {
    const saved = readJsonStorage('selectedAPIs', null);
    return Array.isArray(saved) ? saved : [...(fallback || [])];
}

function setSelectedSourceIds(sourceIds) {
    const normalized = [...new Set(Array.from(sourceIds || []))];
    if (typeof window !== 'undefined' && typeof window.setSelectedApiIds === 'function') {
        window.setSelectedApiIds(normalized);
        return true;
    }
    writeJsonStorage('selectedAPIs', normalized);
    try {
        if (typeof selectedAPIs !== 'undefined' && Array.isArray(selectedAPIs)) {
            selectedAPIs = [...normalized];
        }
    } catch {
        // selectedAPIs 仅在加载了 app.js 的页面中存在
    }
    return false;
}

function isYellowFilterEnabled(storage = (typeof localStorage !== 'undefined' ? localStorage : null)) {
    try {
        return storage?.getItem('yellowFilterEnabled') !== 'false';
    } catch {
        return true;
    }
}

async function mapWithConcurrency(items, limit, mapper, onResult) {
    const list = Array.from(items || []);
    if (list.length === 0) return [];

    const workerCount = Math.min(Math.max(1, Number(limit) || 1), list.length);
    const results = new Array(list.length);
    let nextIndex = 0;

    async function runWorker() {
        while (nextIndex < list.length) {
            const index = nextIndex;
            nextIndex += 1;
            const result = await mapper(list[index], index);
            results[index] = result;
            onResult?.(result, index, results.filter(Boolean));
        }
    }

    await Promise.all(Array.from({ length: workerCount }, runWorker));
    return results;
}

const isDirectPlayableUrl = url => PLAYABLE_MEDIA_URL_PATTERN.test(String(url || '').trim());

function getRuntimeBaseOrigin() {
    if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
        return window.location.origin;
    }
    if (typeof location !== 'undefined' && location?.origin && location.origin !== 'null') {
        return location.origin;
    }
    return '';
}

function normalizeBaseOrigin(baseOrigin) {
    const raw = baseOrigin !== undefined ? String(baseOrigin || '').trim() : getRuntimeBaseOrigin();
    if (!raw || raw === 'null') return '';
    try {
        const parsed = new URL(raw);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
        return parsed.origin && parsed.origin !== 'null' ? parsed.origin : '';
    } catch {
        return '';
    }
}

function parseProxyUrl(url, baseOrigin) {
    const raw = String(url || '').trim();
    if (!raw) return null;
    const origin = normalizeBaseOrigin(baseOrigin);
    if (!origin && /^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(raw)) return null;
    const parseBase = origin || 'http://libretv.local';
    let parsed;
    try {
        parsed = new URL(raw, parseBase);
    } catch {
        return null;
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin !== parseBase) return null;
    const baseProxyPrefix = resolveAppPath('proxy/');
    const matchedPrefix = parsed.pathname.startsWith(baseProxyPrefix)
        ? baseProxyPrefix
        : (parsed.pathname.startsWith('/proxy/') ? '/proxy/' : '');
    if (!matchedPrefix) return null;
    const encoded = parsed.pathname.slice(matchedPrefix.length);
    if (!encoded) return null;
    let targetUrl = '';
    try {
        targetUrl = decodeURIComponent(encoded);
    } catch {
        return null;
    }
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return null;
    return {
        proxyUrl: origin ? parsed.href : (parsed.pathname + parsed.search + parsed.hash),
        targetUrl,
        search: parsed.search,
        hash: parsed.hash
    };
}

function isSameOriginAuthUrl(rawUrl, baseOrigin) {
    const value = String(rawUrl || '').trim();
    if (!value) return false;
    const origin = normalizeBaseOrigin(baseOrigin);
    if (!origin) return false;
    try {
        const parsed = new URL(value, origin);
        if (parsed.origin !== origin || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
            return false;
        }
        const matchesPrefix = (pathname, segment) => {
            const prefix = resolveAppPath(segment);
            const bare = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
            return pathname.startsWith(prefix) || pathname === bare;
        };
        return matchesPrefix(parsed.pathname, 'proxy/') || matchesPrefix(parsed.pathname, 'api/')
            || parsed.pathname.startsWith('/proxy/') || parsed.pathname === '/proxy'
            || parsed.pathname.startsWith('/api/') || parsed.pathname === '/api';
    } catch {
        return false;
    }
}

function linkSignals(...args) {
    let signals;
    let timeoutMs = 0;
    if (args.length > 0 && Array.isArray(args[0])) {
        signals = args[0];
        if (typeof args[1] === 'number') timeoutMs = args[1];
    } else if (args.length >= 2 && typeof args[args.length - 1] === 'number') {
        signals = args.slice(0, -1);
        timeoutMs = args[args.length - 1];
    } else {
        signals = args;
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const listeners = [];
    let aborted = false;
    let timedOut = false;
    let timer = null;

    const cleanup = () => {
        if (timer !== null && typeof clearTimeout === 'function') {
            clearTimeout(timer);
            timer = null;
        }
        for (const [sig, fn] of listeners) {
            sig.removeEventListener?.('abort', fn);
        }
        listeners.length = 0;
    };

    const onExternalAbort = () => {
        if (aborted) return;
        aborted = true;
        cleanup();
        controller?.abort();
    };
    for (const sig of signals) {
        if (!sig) continue;
        if (sig.aborted) {
            onExternalAbort();
            break;
        }
        if (typeof sig.addEventListener === 'function') {
            sig.addEventListener('abort', onExternalAbort, { once: true });
            listeners.push([sig, onExternalAbort]);
        }
    }
    if (!aborted && Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647 && typeof setTimeout === 'function') {
        timer = setTimeout(() => {
            timer = null;
            if (aborted) return;
            timedOut = true;
            aborted = true;
            cleanup();
            controller?.abort();
        }, timeoutMs);
    }

    return {
        signal: controller?.signal,
        get aborted() { return aborted || Boolean(controller?.signal?.aborted); },
        timedOut: () => timedOut,
        cleanup,
        dispose: cleanup
    };
}

function getSourceName(sourceId, fallback = '') {
    const key = String(sourceId || '').trim();
    if (!key) return fallback || '未知来源';
    if (key.startsWith('custom_')) {
        const readCustom = (typeof window !== 'undefined' && typeof window.getCustomApiInfo === 'function')
            ? window.getCustomApiInfo
            : getCustomApiInfo;
        const info = readCustom(key.slice(7));
        return info?.name || fallback || key;
    }
    const siteMap = (typeof window !== 'undefined' && window.API_SITES) ? window.API_SITES : API_SITES;
    return siteMap?.[key]?.name || fallback || key;
}

function createStorageFlusher(onFlush, { delayMs = 300, idleTimeoutMs = 1000, onPageHide = null } = {}) {
    let flushTimer = null;
    let idleHandle = null;
    let dirty = false;

    const clearPending = () => {
        if (flushTimer !== null && typeof clearTimeout === 'function') {
            clearTimeout(flushTimer);
            flushTimer = null;
        }
        if (idleHandle !== null && typeof cancelIdleCallback === 'function') {
            cancelIdleCallback(idleHandle);
            idleHandle = null;
        }
    };

    const flush = () => {
        clearPending();
        if (!dirty) return;
        dirty = false;
        onFlush();
    };

    const schedule = () => {
        dirty = true;
        if (flushTimer !== null || idleHandle !== null) return;
        if (typeof requestIdleCallback === 'function') {
            idleHandle = requestIdleCallback(() => {
                idleHandle = null;
                flush();
            }, { timeout: idleTimeoutMs });
        } else if (typeof setTimeout === 'function') {
            flushTimer = setTimeout(() => {
                flushTimer = null;
                flush();
            }, delayMs);
        }
    };

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('pagehide', () => {
            onPageHide?.();
            flush();
        });
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') flush();
        });
    }

    return {
        schedule,
        flush,
        clearPending,
        markDirty() { dirty = true; }
    };
}

function parseVodQueryEntries(rawQuery) {
    const query = String(rawQuery || '').replace(/^[?&]+/, '');
    if (!query) return [];
    if (typeof URLSearchParams === 'function') {
        return [...new URLSearchParams(query).entries()];
    }
    const decodePart = value => {
        const spaced = value.replace(/\+/g, ' ');
        try {
            return decodeURIComponent(spaced);
        } catch {
            return spaced;
        }
    };
    const entries = [];
    for (const part of query.split('&')) {
        if (!part) continue;
        const eq = part.indexOf('=');
        const key = eq >= 0 ? part.slice(0, eq) : part;
        const value = eq >= 0 ? part.slice(eq + 1) : '';
        entries.push([decodePart(key), decodePart(value)]);
    }
    return entries;
}

function buildVodApiUrl(baseUrl, params = {}) {
    const rawBase = String(baseUrl || '').trim();
    if (!rawBase) return '';
    const entries = typeof params === 'string'
        ? parseVodQueryEntries(params)
        : (params && typeof params === 'object'
            ? Object.entries(params).filter(([, value]) => value !== undefined && value !== null).map(([key, value]) => [key, String(value)])
            : []);
    if (typeof URL === 'function') {
        try {
            const parsed = new URL(rawBase);
            for (const [key, value] of entries) {
                parsed.searchParams.set(key, value);
            }
            return parsed.toString();
        } catch {
            // Fall back to bounded string query append below for relative/non-standard URLs.
        }
    }
    if (!entries.length) return rawBase;
    const hashIdx = rawBase.indexOf('#');
    const withoutHash = hashIdx >= 0 ? rawBase.slice(0, hashIdx) : rawBase;
    const hash = hashIdx >= 0 ? rawBase.slice(hashIdx) : '';
    const qIdx = withoutHash.indexOf('?');
    const pathPart = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
    const existing = qIdx >= 0 ? parseVodQueryEntries(withoutHash.slice(qIdx + 1)) : [];
    const overrideMap = new Map(entries);
    const appliedKeys = new Set();
    const merged = [];
    for (const [key, value] of existing) {
        if (!overrideMap.has(key)) {
            merged.push([key, value]);
        } else if (!appliedKeys.has(key)) {
            appliedKeys.add(key);
            merged.push([key, overrideMap.get(key)]);
        }
    }
    for (const [key, value] of overrideMap.entries()) {
        if (!appliedKeys.has(key)) {
            appliedKeys.add(key);
            merged.push([key, value]);
        }
    }
    const qs = merged
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
        .join('&');
    return `${pathPart}?${qs}${hash}`;
}

const SourceUtils = {
    PLAYABLE_URL_PATTERN: PLAYABLE_MEDIA_URL_PATTERN,
    PLAYABLE_IN_TEXT_PATTERN,
    getAppBasePath,
    resolveAppPath,
    isElementVisible,
    readJson: readJsonStorage,
    writeJson: writeJsonStorage,
    buildVodApiUrl,
    getSourceName,
    getSelectedSourceIds,
    setSelectedSourceIds,
    createStorageFlusher,
    mapWithConcurrency,
    parseProxyUrl,
    linkSignals,
    isSameOriginAuthUrl,
    isDirectPlayableUrl,
    isPlayableMediaUrl: isDirectPlayableUrl,
    hasPlayableMediaUrl: text => PLAYABLE_IN_TEXT_PATTERN.test(String(text || '')),
    escapeHtml: escapeHtmlAttr
};

// 暴露到全局
window.API_SITES = API_SITES;
window.extendAPISites = extendAPISites;
window.PROXY_URL = PROXY_URL;
window.SITE_CONFIG = SITE_CONFIG;
window.DEFAULT_SELECTED_APIS = DEFAULT_SELECTED_APIS;
window.DEFAULT_API_MIGRATION_KEY = DEFAULT_API_MIGRATION_KEY;
window.DEFAULT_API_MIGRATION_VERSION = DEFAULT_API_MIGRATION_VERSION;
window.escapeHtmlAttr = escapeHtmlAttr;
window.escapeHtml = escapeHtmlAttr;
window.inlineJsArg = inlineJsArg;
window.normalizeImageUrl = normalizeImageUrl;
window.createImagePlaceholder = createImagePlaceholder;
window.setImageProxyFallback = setImageProxyFallback;
window.setImagePlaceholder = setImagePlaceholder;
window.getCustomApiInfo = getCustomApiInfo;
window.getDetailApiParamsForSource = getDetailApiParamsForSource;
window.isYellowFilterEnabled = isYellowFilterEnabled;
window.isElementVisible = isElementVisible;
window.SourceUtils = SourceUtils;


// 抽象API请求配置
const API_CONFIG = {
    search: {
        // 只拼接参数部分，不再包含 /api.php/provide/vod/
        path: '?ac=videolist&wd=',
        pagePath: '?ac=videolist&wd={query}&pg={page}',
        // 每页都带完整播放地址；宽泛关键词翻满 50 页会对每个源打出几十个并发代理请求，容易被源站限流
        maxPages: 10, // 最大获取页数（约 200 条）
        pageConcurrency: 3, // 单个源同时请求的翻页数
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Accept': 'application/json'
        }
    },
    detail: {
        // 只拼接参数部分
        path: '?ac=videolist&ids=',
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Accept': 'application/json'
        }
    }
};

// 优化后的正则表达式模式
const M3U8_PATTERN = /\$https?:\/\/[^"'\s]+?\.m3u8/g;

// 视频播放相关配置（仅保留当前仍被引用的存储键配置）
const PLAYER_CONFIG = {
    adFilteringStorage: 'adFilteringEnabled' // 存储广告过滤设置的键名
};

// 隐藏内置黄色采集站API的变量
const HIDE_BUILTIN_ADULT_APIS = false;
