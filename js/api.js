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

// 改进的API请求处理函数
async function handleApiRequest(url) {
    const customApi = url.searchParams.get('customApi') || '';
    const customDetail = url.searchParams.get('customDetail') || '';
    const defaultSource = (window.DEFAULT_SELECTED_APIS && window.DEFAULT_SELECTED_APIS[0]) || Object.keys(window.API_SITES || {})[0] || '';
    const source = url.searchParams.get('source') || defaultSource;
    
    try {
        if (url.pathname === '/api/search') {
            const searchQuery = url.searchParams.get('wd');
            if (!searchQuery) {
                throw new Error('缺少搜索参数');
            }
            
            // 验证API和source的有效性
            if (source === 'custom' && !customApi) {
                throw new Error('使用自定义API时必须提供API地址');
            }
            
            if (!API_SITES[source] && source !== 'custom') {
                throw new Error('无效的API来源');
            }
            
            const apiUrl = customApi
                ? `${customApi}${API_CONFIG.search.path}${encodeURIComponent(searchQuery)}`
                : `${API_SITES[source].api}${API_CONFIG.search.path}${encodeURIComponent(searchQuery)}`;
            
            // 添加超时处理
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 10000);
            
            try {
                const proxiedUrl = PROXY_URL + encodeURIComponent(apiUrl);
                    
                const response = await fetch(proxiedUrl, {
                    headers: API_CONFIG.search.headers,
                    signal: controller.signal
                });
                
                clearTimeout(timeoutId);
                
                if (response.status === 401) {
                    window.handleAuthExpired?.();
                }
                if (!response.ok) {
                    throw new Error(`API请求失败: ${response.status}`);
                }
                
                const data = await response.json();
                
                // 检查JSON格式的有效性
                if (!data || !Array.isArray(data.list)) {
                    throw new Error('API返回的数据格式无效');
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
                clearTimeout(timeoutId);
                throw fetchError;
            }
        }

        // 详情处理
        if (url.pathname === '/api/detail') {
            const id = url.searchParams.get('id');
            const sourceCode = url.searchParams.get('source') || defaultSource; // 获取源代码
            
            if (!id) {
                throw new Error('缺少视频ID参数');
            }
            
            // 验证ID格式 - 只允许数字和有限的特殊字符
            if (!/^[\w-]+$/.test(id)) {
                throw new Error('无效的视频ID格式');
            }

            // 验证API和source的有效性
            if (sourceCode === 'custom' && !customApi) {
                throw new Error('使用自定义API时必须提供API地址');
            }
            
            if (!API_SITES[sourceCode] && sourceCode !== 'custom') {
                throw new Error('无效的API来源');
            }

            // 对于有detail参数的源，都使用特殊处理方式
            if (sourceCode !== 'custom' && API_SITES[sourceCode].detail) {
                return await handleSpecialSourceDetail(id, sourceCode);
            }
            
            // 如果是自定义API，并且传递了detail参数，尝试特殊处理
            // 优先 customDetail
            if (sourceCode === 'custom' && customDetail) {
                return await handleCustomApiSpecialDetail(id, customDetail);
            }
            if (sourceCode === 'custom' && url.searchParams.get('useDetail') === 'true') {
                return await handleCustomApiSpecialDetail(id, customApi);
            }
            
            const detailUrl = customApi
                ? `${customApi}${API_CONFIG.detail.path}${id}`
                : `${API_SITES[sourceCode].api}${API_CONFIG.detail.path}${id}`;
            
            // 添加超时处理
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 10000);
            
            try {
                const proxiedUrl = PROXY_URL + encodeURIComponent(detailUrl);
                    
                const response = await fetch(proxiedUrl, {
                    headers: API_CONFIG.detail.headers,
                    signal: controller.signal
                });
                
                clearTimeout(timeoutId);
                
                if (response.status === 401) {
                    window.handleAuthExpired?.();
                }
                if (!response.ok) {
                    throw new Error(`详情请求失败: ${response.status}`);
                }
                
                // 解析JSON
                const data = await response.json();
                
                // 检查返回的数据是否有效
                if (!data || !data.list || !Array.isArray(data.list) || data.list.length === 0) {
                    throw new Error('获取到的详情内容无效');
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
                clearTimeout(timeoutId);
                throw fetchError;
            }
        }

        throw new Error('未知的API路径');
    } catch (error) {
        console.error('API处理错误:', error);
        return JSON.stringify({
            code: 400,
            msg: error.message || '请求处理失败',
            list: [],
            episodes: [],
        });
    }
}

// 特殊详情页 HTML 抓取与解析（内置源与自定义 API 共用）
async function fetchSpecialSourceDetail(id, { baseUrl, sourceName, sourceCode, errorPrefix, logPrefix }) {
    const detailUrl = `${baseUrl}/index.php/vod/detail/id/${id}.html`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    try {
        const response = await fetch(PROXY_URL + encodeURIComponent(detailUrl), {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            },
            signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (response.status === 401) {
            window.handleAuthExpired?.();
        }
        if (!response.ok) {
            throw new Error(`${errorPrefix}: ${response.status}`);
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
        matches = [...new Set(matches)].map(link => {
            link = link.substring(1);
            const parenIndex = link.indexOf('(');
            return parenIndex > 0 ? link.substring(0, parenIndex) : link;
        });

        const titleMatch = html.match(/<h1[^>]*>([^<]+)<\/h1>/);
        const descMatch = html.match(/<div[^>]*class=["']sketch["'][^>]*>([\s\S]*?)<\/div>/);
        return JSON.stringify({
            code: 200,
            episodes: matches,
            detailUrl,
            videoInfo: {
                title: titleMatch ? titleMatch[1].trim() : '',
                desc: descMatch ? descMatch[1].replace(/<[^>]+>/g, ' ').trim() : '',
                source_name: sourceName,
                source_code: sourceCode
            }
        });
    } catch (error) {
        clearTimeout(timeoutId);
        console.error(`${logPrefix}详情获取失败:`, error);
        throw error;
    }
}

function handleCustomApiSpecialDetail(id, customApi) {
    return fetchSpecialSourceDetail(id, {
        baseUrl: customApi,
        sourceName: '自定义源',
        sourceCode: 'custom',
        errorPrefix: '自定义API详情页请求失败',
        logPrefix: '自定义API'
    });
}

function handleSpecialSourceDetail(id, sourceCode) {
    const site = API_SITES[sourceCode];
    return fetchSpecialSourceDetail(id, {
        baseUrl: site.detail,
        sourceName: site.name,
        sourceCode,
        errorPrefix: '详情页请求失败',
        logPrefix: site.name
    });
}

// 拦截API请求
(function() {
    const originalFetch = window.fetch;
    const INTERCEPTED_API_PATHS = new Set(['/api/search', '/api/detail']);
    
    window.fetch = async function(input, init) {
        const requestUrl = new URL(typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input), window.location.origin);

        // Only intercept exact client-side API paths; never intercept /api/auth/* or /api/v1/*.
        if (requestUrl.origin === window.location.origin && INTERCEPTED_API_PATHS.has(requestUrl.pathname)) {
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
            try {
                const data = await handleApiRequest(requestUrl);
                return new Response(data, {
                    headers: {
                        'Content-Type': 'application/json',
                    },
                });
            } catch (error) {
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
