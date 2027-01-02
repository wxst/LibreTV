function extractUrlsFromPlaySource(playSource) {
    return String(playSource || '')
        .split('#')
        .map(episode => {
            const separatorIndex = episode.indexOf('$');
            const rawUrl = separatorIndex >= 0 ? episode.slice(separatorIndex + 1) : episode;
            return rawUrl.trim();
        })
        .filter(url => /^https?:\/\//i.test(url));
}

function extractPlayableEpisodeNames(videoDetail, episodes) {
    for (const group of String(videoDetail?.vod_play_url || '').split('$$$')) {
        const entries = group.split('#').map(entry => {
            const separator = entry.indexOf('$');
            return { url: (separator >= 0 ? entry.slice(separator + 1) : entry).trim(), name: separator >= 0 ? entry.slice(0, separator).trim() : '' };
        }).filter(entry => window.SourceUtils.isDirectPlayableUrl(entry.url));
        if (entries.length === episodes.length && entries.every((entry, index) => entry.url === episodes[index])) {
            return entries.map(entry => entry.name);
        }
    }
    return episodes.map(() => '');
}

function extractPlayableEpisodes(videoDetail) {
    if (!videoDetail) return [];

    const playSources = String(videoDetail.vod_play_url || '').split('$$$');
    const playSourceNames = String(videoDetail.vod_play_from || '').split('$$$');
    const sourceGroups = playSources.map((source, index) => {
        const urls = extractUrlsFromPlaySource(source);
        const playableUrls = urls.filter(url => window.SourceUtils.isDirectPlayableUrl(url));
        const sourceName = playSourceNames[index] || '';
        return { sourceName, urls, playableUrls };
    });

    const m3u8Source = sourceGroups.find(group =>
        /m3u8|hls/i.test(group.sourceName) && group.playableUrls.length > 0
    );
    if (m3u8Source) return m3u8Source.playableUrls;

    const directSource = sourceGroups.find(group => group.playableUrls.length > 0);
    if (directSource) return directSource.playableUrls;

    const fallbackSource = sourceGroups.find(group => group.urls.length > 0);
    if (fallbackSource) return fallbackSource.urls;

    const contentMatches = String(videoDetail.vod_content || '').match(M3U8_PATTERN) || [];
    return contentMatches.map(link => link.replace(/^\$/, ''));
}

function createApiError(message, status = 400) {
    const error = new Error(message);
    error.status = status;
    return error;
}

function createAbortError(message = 'Aborted') {
    try {
        return new DOMException(message, 'AbortError');
    } catch {
        const error = new Error(message);
        error.name = 'AbortError';
        return error;
    }
}

function isApiSameOriginAuthUrl(rawUrl) {
    if (typeof window !== 'undefined' && typeof window.SourceUtils?.isSameOriginAuthUrl === 'function') {
        return window.SourceUtils.isSameOriginAuthUrl(rawUrl);
    }
    const value = String(rawUrl || '').trim();
    if (!value) return false;
    const origin = (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null')
        ? window.location.origin
        : (typeof location !== 'undefined' && location?.origin && location.origin !== 'null' ? location.origin : '');
    if (!origin) return false;
    try {
        const parsed = new URL(value, origin);
        if (parsed.origin !== origin || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
            return false;
        }
        return parsed.pathname.startsWith('/proxy/') || parsed.pathname === '/proxy'
            || parsed.pathname.startsWith('/api/') || parsed.pathname === '/api';
    } catch {
        return false;
    }
}

function resolveApiAppPath(relPath) {
    if (typeof window !== 'undefined' && typeof window.SourceUtils?.resolveAppPath === 'function') {
        return window.SourceUtils.resolveAppPath(relPath);
    }
    const rel = String(relPath ?? '').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    return rel ? `/${rel}` : '/';
}

function toApiRelativePathname(pathname) {
    const raw = String(pathname || '');
    const base = typeof window !== 'undefined' && typeof window.SourceUtils?.getAppBasePath === 'function'
        ? window.SourceUtils.getAppBasePath()
        : '/';
    if (base !== '/' && raw.startsWith(base)) {
        return `/${raw.slice(base.length)}`;
    }
    return raw;
}

function createApiRequestGuard(outerSignal, timeoutMs = 10000) {
    if (typeof window !== 'undefined' && typeof window.SourceUtils?.linkSignals === 'function') {
        return window.SourceUtils.linkSignals(outerSignal ? [outerSignal] : [], timeoutMs);
    }
    const controller = new AbortController();
    let timedOut = false;
    let timer = null;
    const onOuterAbort = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        controller.abort();
    };
    if (outerSignal?.aborted) {
        controller.abort();
    } else {
        outerSignal?.addEventListener?.('abort', onOuterAbort, { once: true });
        if (Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647) {
            timer = setTimeout(() => {
                timer = null;
                timedOut = true;
                controller.abort();
            }, timeoutMs);
        }
    }
    return {
        signal: controller.signal,
        timedOut: () => timedOut,
        dispose() {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            outerSignal?.removeEventListener?.('abort', onOuterAbort);
        }
    };
}

function resolveApiErrorStatus(error, outerSignal, timedOut = false) {
    if (Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599) {
        return error.status;
    }
    if (outerSignal?.aborted) return 499;
    if (timedOut || error?.name === 'AbortError') return 504;
    return 502;
}

// 统一视频详情请求封装：强制校验 apiParams 非空，杜绝回落默认源；超时覆盖完整读体
async function fetchVodDetail(source, id, opts = {}) {
    const {
        signal = null,
        timeoutMs = 8000,
        cacheBust = false,
        cache,
        customApi,
        customDetail
    } = opts || {};
    const safeId = String(id ?? '').trim();
    if (!safeId) {
        throw createApiError('缺少视频ID参数', 400);
    }
    const apiParams = typeof window !== 'undefined' && typeof window.getDetailApiParamsForSource === 'function'
        ? window.getDetailApiParamsForSource(source, customApi, customDetail)
        : '';
    if (!apiParams) {
        throw createApiError('API配置无效', 400);
    }
    if (signal?.aborted) {
        throw createAbortError();
    }

    const requestUrl = `${resolveApiAppPath('api/detail')}?id=${encodeURIComponent(safeId)}${apiParams}${cacheBust ? `&_t=${Date.now()}` : ''}`;
    const guard = createApiRequestGuard(signal, timeoutMs);
    try {
        const fetchOptions = {
            method: 'GET',
            signal: guard.signal
        };
        if (cache) fetchOptions.cache = cache;
        else if (cacheBust) fetchOptions.cache = 'no-cache';

        const response = await fetch(requestUrl, fetchOptions);
        if (response.status === 401) {
            if (isApiSameOriginAuthUrl(response.url || requestUrl)) {
                window.handleAuthExpired?.();
            }
            throw createApiError('登录已过期，请重新验证', 401);
        }
        if (!response.ok) {
            let errorMessage = `获取播放资源失败（HTTP ${response.status}）`;
            try {
                const errData = await response.json();
                if (typeof errData?.msg === 'string' && errData.msg.trim()) {
                    errorMessage = errData.msg.trim();
                }
            } catch { /* 非 JSON 错误体保留泛型 HTTP 文案 */ }
            throw createApiError(errorMessage, response.status);
        }

        const data = await response.json();
        if (data && typeof data.code === 'number' && data.code >= 400) {
            if (data.code === 401 && isApiSameOriginAuthUrl(response.url || requestUrl)) {
                window.handleAuthExpired?.();
            }
            throw createApiError(data.msg || '获取播放资源失败', data.code);
        }
        return data;
    } catch (error) {
        if (guard.timedOut()) {
            throw createApiError('请求超时', 504);
        }
        throw error;
    } finally {
        guard.dispose();
    }
}

if (typeof window !== 'undefined') {
    window.fetchVodDetail = fetchVodDetail;
}

function buildApiVodUrl(baseUrl, params) {
    if (typeof window !== 'undefined' && typeof window.SourceUtils?.buildVodApiUrl === 'function') {
        return window.SourceUtils.buildVodApiUrl(baseUrl, params);
    }
    const rawBase = String(baseUrl || '').trim();
    if (!rawBase) return '';
    const entries = typeof params === 'string'
        ? String(params).replace(/^[?&]+/, '').split('&').filter(Boolean).map(part => {
            const eq = part.indexOf('=');
            const dec = v => { try { return decodeURIComponent(v.replace(/\+/g, ' ')); } catch { return v; } };
            return [dec(eq >= 0 ? part.slice(0, eq) : part), dec(eq >= 0 ? part.slice(eq + 1) : '')];
        })
        : Object.entries(params || {}).filter(([, value]) => value !== undefined && value !== null).map(([key, value]) => [key, String(value)]);
    if (typeof URL === 'function') {
        try {
            const parsed = new URL(rawBase);
            for (const [key, value] of entries) parsed.searchParams.set(key, value);
            return parsed.toString();
        } catch { /* fall through */ }
    }
    const sep = rawBase.includes('?') ? (/[?&]$/.test(rawBase) ? '' : '&') : '?';
    return `${rawBase}${sep}${entries.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')}`;
}

// 改进的API请求处理函数
async function handleApiRequest(url, options = {}) {
    const outerSignal = options?.signal || null;
    const rawCustomApi = url.searchParams.get('customApi') || '';
    const rawCustomDetail = url.searchParams.get('customDetail') || '';
    const defaultSource = (window.DEFAULT_SELECTED_APIS && window.DEFAULT_SELECTED_APIS[0]) || Object.keys(window.API_SITES || {})[0] || '';
    const source = url.searchParams.get('source') || defaultSource;
    const customApi = source === 'custom' ? rawCustomApi : '';
    const customDetail = source === 'custom' ? rawCustomDetail : '';
    let activeTimedOut = false;
    
    try {
        if (outerSignal?.aborted) {
            throw createAbortError();
        }
        const apiPathname = toApiRelativePathname(url.pathname);
        if (apiPathname === '/api/search') {
            const searchQuery = url.searchParams.get('wd');
            if (!searchQuery) {
                throw createApiError('缺少搜索参数', 400);
            }
            
            // 验证API和source的有效性
            if (source === 'custom' && !customApi) {
                throw createApiError('使用自定义API时必须提供API地址', 400);
            }
            
            if (!API_SITES[source] && source !== 'custom') {
                throw createApiError('无效的API来源', 400);
            }
            
            const apiUrl = buildApiVodUrl(
                source === 'custom' ? customApi : API_SITES[source].api,
                `${API_CONFIG.search.path}${encodeURIComponent(searchQuery)}`
            );
            
            // 添加超时并透传调用方 signal，保持到响应体读取完成
            const guard = createApiRequestGuard(outerSignal, 10000);
            
            try {
                const proxiedUrl = PROXY_URL + encodeURIComponent(apiUrl);
                    
                const response = await fetch(proxiedUrl, {
                    headers: API_CONFIG.search.headers,
                    signal: guard.signal
                });
                
                if (response.status === 401) {
                    window.handleAuthExpired?.();
                    throw createApiError('登录已过期，请重新验证', 401);
                }
                if (!response.ok) {
                    throw createApiError(`API请求失败: ${response.status}`, response.status >= 400 && response.status <= 599 ? response.status : 502);
                }
                
                const data = await response.json();
                
                // 检查JSON格式的有效性
                if (!data || !Array.isArray(data.list)) {
                    throw createApiError('API返回的数据格式无效', 502);
                }
                
                // 添加源信息到每个结果
                data.list.forEach(item => {
                    item.source_name = source === 'custom' ? '自定义源' : API_SITES[source].name;
                    item.source_code = source;
                    // 对于自定义源，添加API URL信息
                    if (source === 'custom') {
                        item.api_url = customApi;
                    }
                });
                
                return JSON.stringify({
                    code: 200,
                    list: data.list || [],
                });
            } catch (fetchError) {
                activeTimedOut = guard.timedOut();
                throw fetchError;
            } finally {
                guard.dispose();
            }
        }

        // 详情处理
        if (apiPathname === '/api/detail') {
            const id = url.searchParams.get('id');
            const sourceCode = url.searchParams.get('source') || defaultSource; // 获取源代码
            
            if (!id) {
                throw createApiError('缺少视频ID参数', 400);
            }
            
            // 验证ID格式 - 只允许数字和有限的特殊字符
            if (!/^[\w-]+$/.test(id)) {
                throw createApiError('无效的视频ID格式', 400);
            }

            // 验证API和source的有效性
            if (sourceCode === 'custom' && !customApi) {
                throw createApiError('使用自定义API时必须提供API地址', 400);
            }
            
            if (!API_SITES[sourceCode] && sourceCode !== 'custom') {
                throw createApiError('无效的API来源', 400);
            }

            // 对于有detail参数的源，都使用特殊处理方式
            if (sourceCode !== 'custom' && API_SITES[sourceCode].detail) {
                return await handleSpecialSourceDetail(id, sourceCode, outerSignal);
            }
            
            // 如果是自定义API，并且传递了detail参数，尝试特殊处理
            // 优先 customDetail
            if (sourceCode === 'custom' && customDetail) {
                return await handleCustomApiSpecialDetail(id, customDetail, outerSignal);
            }
            if (sourceCode === 'custom' && url.searchParams.get('useDetail') === 'true') {
                return await handleCustomApiSpecialDetail(id, customApi, outerSignal);
            }
            
            const detailUrl = buildApiVodUrl(
                sourceCode === 'custom' ? customApi : API_SITES[sourceCode].api,
                `${API_CONFIG.detail.path}${encodeURIComponent(id)}`
            );
            
            // 添加超时并透传调用方 signal，保持到响应体读取完成
            const guard = createApiRequestGuard(outerSignal, 10000);
            
            try {
                const proxiedUrl = PROXY_URL + encodeURIComponent(detailUrl);
                    
                const response = await fetch(proxiedUrl, {
                    headers: API_CONFIG.detail.headers,
                    signal: guard.signal
                });
                
                if (response.status === 401) {
                    window.handleAuthExpired?.();
                    throw createApiError('登录已过期，请重新验证', 401);
                }
                if (!response.ok) {
                    throw createApiError(`详情请求失败: ${response.status}`, response.status >= 400 && response.status <= 599 ? response.status : 502);
                }
                
                // 解析JSON
                const data = await response.json();
                
                // 检查返回的数据是否有效
                if (!data || !data.list || !Array.isArray(data.list) || data.list.length === 0) {
                    throw createApiError('获取到的详情内容无效', 502);
                }
                
                // 获取第一个匹配的视频详情
                const videoDetail = data.list[0];
                
                const episodes = extractPlayableEpisodes(videoDetail);
                
                return JSON.stringify({
                    code: 200,
                    episodes: episodes,
                    episodeNames: extractPlayableEpisodeNames(videoDetail, episodes),
                    detailUrl: detailUrl,
                    videoInfo: {
                        title: videoDetail.vod_name,
                        cover: videoDetail.vod_pic,
                        desc: videoDetail.vod_content,
                        type: videoDetail.type_name,
                        categoryId: videoDetail.type_id,
                        className: videoDetail.vod_class,
                        year: videoDetail.vod_year,
                        releaseDate: videoDetail.vod_pubdate,
                        area: videoDetail.vod_area,
                        director: videoDetail.vod_director,
                        actor: videoDetail.vod_actor,
                        remarks: videoDetail.vod_remarks,
                        // 资源站自带的豆瓣条目（0 表示未关联）
                        doubanId: Number(videoDetail.vod_douban_id) > 0 ? Number(videoDetail.vod_douban_id) : 0,
                        doubanScore: videoDetail.vod_douban_score || '',
                        // 添加源信息
                        source_name: sourceCode === 'custom' ? '自定义源' : API_SITES[sourceCode].name,
                        source_code: sourceCode
                    }
                });
            } catch (fetchError) {
                activeTimedOut = guard.timedOut();
                throw fetchError;
            } finally {
                guard.dispose();
            }
        }

        throw createApiError('未知的API路径', 404);
    } catch (error) {
        const status = resolveApiErrorStatus(error, outerSignal, activeTimedOut);
        console.error('API处理错误:', error);
        return JSON.stringify({
            code: status,
            msg: status === 504 && activeTimedOut ? '请求超时' : (error.message || '请求处理失败'),
            list: [],
            episodes: [],
        });
    }
}

// 特殊详情页 HTML 抓取与解析（内置源与自定义 API 共用）
async function fetchSpecialSourceDetail(id, { baseUrl, sourceName, sourceCode, errorPrefix, logPrefix, signal }) {
    const normalizedBaseUrl = String(baseUrl || '').replace(/\/+$/, '');
    const detailUrl = `${normalizedBaseUrl}/index.php/vod/detail/id/${id}.html`;
    const guard = createApiRequestGuard(signal, 10000);
    try {
        const response = await fetch(PROXY_URL + encodeURIComponent(detailUrl), {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            },
            signal: guard.signal
        });

        if (response.status === 401) {
            window.handleAuthExpired?.();
            throw createApiError('登录已过期，请重新验证', 401);
        }
        if (!response.ok) {
            throw createApiError(`${errorPrefix}: ${response.status}`, response.status >= 400 && response.status <= 599 ? response.status : 502);
        }

        const html = await response.text();
        let matches = [];
        if (sourceCode === 'ffzy') {
            const ffzyPattern = /\$(https?:\/\/[^"'\s]+?\/\d{8}\/\d+_[a-f0-9]+\/index\.m3u8)/g;
            matches = html.match(ffzyPattern) || [];
        }
        if (matches.length === 0) {
            const generalPattern = /\$(https?:\/\/[^"'\s]+?\.m3u8)/g;
            matches = html.match(generalPattern) || [];
        }
        // 先去除前导 `$` 并截断 `(` 参数，再去重，避免归一化后产生重复集
        const episodes = [];
        const seen = new Set();
        for (const raw of matches) {
            let link = raw.startsWith('$') ? raw.substring(1) : raw;
            const parenIndex = link.indexOf('(');
            if (parenIndex > 0) link = link.substring(0, parenIndex);
            link = link.trim();
            if (link && !seen.has(link)) {
                seen.add(link);
                episodes.push(link);
            }
        }
        const episodeNames = episodes.map(() => '');

        const titleMatch = html.match(/<h1[^>]*>([^<]+)<\/h1>/);
        const descMatch = html.match(/<div[^>]*class=["']sketch["'][^>]*>([\s\S]*?)<\/div>/);
        return JSON.stringify({
            code: 200,
            episodes,
            episodeNames,
            detailUrl,
            videoInfo: {
                title: titleMatch ? titleMatch[1].trim() : '',
                desc: descMatch ? descMatch[1].replace(/<[^>]+>/g, ' ').trim() : '',
                source_name: sourceName,
                source_code: sourceCode
            }
        });
    } catch (error) {
        if (guard.timedOut()) {
            const timeoutError = createApiError('请求超时', 504);
            console.error(`${logPrefix}详情获取失败:`, timeoutError);
            throw timeoutError;
        }
        console.error(`${logPrefix}详情获取失败:`, error);
        throw error;
    } finally {
        guard.dispose();
    }
}

function handleCustomApiSpecialDetail(id, customApi, signal) {
    return fetchSpecialSourceDetail(id, {
        baseUrl: customApi,
        sourceName: '自定义源',
        sourceCode: 'custom',
        errorPrefix: '自定义API详情页请求失败',
        logPrefix: '自定义API',
        signal
    });
}

function handleSpecialSourceDetail(id, sourceCode, signal) {
    const site = API_SITES[sourceCode];
    return fetchSpecialSourceDetail(id, {
        baseUrl: site.detail,
        sourceName: site.name,
        sourceCode,
        errorPrefix: '详情页请求失败',
        logPrefix: site.name,
        signal
    });
}

// 拦截API请求
(function() {
    const originalFetch = window.fetch;
    const INTERCEPTED_API_PATHS = new Set(['/api/search', '/api/detail']);
    window.__libretvApiFetchInstalled = true;
    
    window.fetch = async function(input, init) {
        const requestUrl = new URL(typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input), window.location.origin);
        const callerSignal = init?.signal || (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined);

        // Only intercept exact client-side API paths; never intercept /api/auth/* or /api/v1/*.
        if (requestUrl.origin === window.location.origin && INTERCEPTED_API_PATHS.has(toApiRelativePathname(requestUrl.pathname))) {
            if (window.isPasswordProtected && window.isPasswordVerified) {
                if (window.isPasswordProtected() && !window.isPasswordVerified()) {
                    window.handleAuthExpired?.();
                    return new Response(JSON.stringify({
                        code: 401,
                        msg: '未授权：请先完成访问验证',
                    }), {
                        status: 401,
                        headers: {
                            'Content-Type': 'application/json',
                        },
                    });
                }
            }
            if (window.isPasswordRequired && window.isPasswordRequired()) {
                window.handleAuthExpired?.();
                return new Response(JSON.stringify({
                    code: 401,
                    msg: '未授权：请先配置访问密码',
                }), {
                    status: 401,
                    headers: {
                        'Content-Type': 'application/json',
                    },
                });
            }
            if (callerSignal?.aborted) {
                throw createAbortError();
            }
            try {
                const data = await handleApiRequest(requestUrl, { signal: callerSignal });
                if (callerSignal?.aborted) {
                    throw createAbortError();
                }
                let status = 200;
                try {
                    const parsed = JSON.parse(data);
                    if (Number.isInteger(parsed?.code) && parsed.code >= 200 && parsed.code <= 599
                        && parsed.code !== 204 && parsed.code !== 205 && parsed.code !== 304) {
                        status = parsed.code;
                    }
                } catch { /* 非JSON兜底按200处理 */ }
                return new Response(data, {
                    status,
                    headers: {
                        'Content-Type': 'application/json',
                    },
                });
            } catch (error) {
                if (error?.name === 'AbortError' && callerSignal?.aborted) {
                    throw error;
                }
                return new Response(JSON.stringify({
                    code: 500,
                    msg: '服务器内部错误',
                }), {
                    status: 500,
                    headers: {
                        'Content-Type': 'application/json',
                    },
                });
            }
        }
        
        // 非API请求使用原始fetch
        return originalFetch.apply(this, arguments);
    };
})();
