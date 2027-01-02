// Unified source health diagnostics, daily autopilot upkeep, and speed benchmark engine.
// Consolidates manual diagnostics (diagnostics.html), daily health probes (SourceAutopilot),
// and first-run/weekly throughput selection (SourceBenchmark) behind one probe lock and
// one startup scheduler, backed by window.SourceUtils and window.SourceSpeed.
(() => {
    const SOURCE_HEALTH_STORAGE_KEY = 'sourceHealthReport';
    const SOURCE_HEALTH_CHECKED_AT_KEY = 'sourceHealthCheckedAt';
    const SOURCE_HEALTH_TTL_MS = 24 * 60 * 60 * 1000;
    const SOURCE_HEALTH_CONCURRENCY = 10;
    const PROBE_QUERY = '阿凡达';

    const HISTORY_KEY = window.SourceRanking?.HISTORY_KEY || 'sourceHealthHistoryV1';
    const AUTOPILOT_STATE_KEY = 'sourceAutopilotV1';
    const AUTOPILOT_INTERVAL_MS = 20 * 60 * 60 * 1000;
    const AUTOPILOT_CONCURRENCY = 3;
    const HISTORY_LIMIT = 10;
    const FAILED_DAYS_TO_DISABLE = 3;
    const FORBIDDEN_DAYS_TO_DISABLE = 2;
    const HEALTHY_DAYS_TO_SUGGEST = 2;
    const DISMISS_MS = 30 * 24 * 60 * 60 * 1000;
    const NOTICE_MS = 14 * 24 * 60 * 60 * 1000;
    const FORBIDDEN = /forbid|不支持搜索|禁止搜索|关闭搜索/i;
    const UNREACHABLE = '无法访问';
    const OUTAGE_SHARE = 0.6;

    const BENCHMARK_STORE_KEY = window.SourceRanking?.BENCHMARK_STORE_KEY || 'sourceBenchmarkV1';
    const BENCHMARK_PICK = 6;
    const BENCHMARK_ADULT_PICK = 4;
    const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
    const SLOW_RATIO = 3;
    const MIN_PLAYABLE = 3;
    const FIRST_RUN_DELAY_MS = 8000;
    const BENCHMARK_SEARCH_CONCURRENCY = 4;
    const BENCHMARK_PROBE_TIMEOUT_MS = 8000;
    const BENCHMARK_PROBE_QUERIES = ['繁花', '狂飙', '流浪地球'];

    // ---- Shared helpers (reusing js/config.js SourceUtils) ----

    const utils = () => window.SourceUtils;
    const readJson = (key, fallback) => utils().readJson(key, fallback);
    const writeJson = (key, value) => utils().writeJson(key, value);
    const sites = () => window.API_SITES || {};
    const currentSelected = (fallback = window.DEFAULT_SELECTED_APIS || []) => utils().getSelectedSourceIds(fallback);
    const applySelection = ids => utils().setSelectedSourceIds(ids);
    const isPlayableMediaUrl = url => utils().isPlayableMediaUrl(url);
    const buildVodApiUrl = (baseUrl, params) => {
        if (typeof utils()?.buildVodApiUrl === 'function') {
            return utils().buildVodApiUrl(baseUrl, params);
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
    };

    function sourceName(id, customFallback = '') {
        if (typeof utils()?.getSourceName === 'function') {
            return utils().getSourceName(id, String(id || '').startsWith('custom_') ? customFallback : '');
        }
        if (id.startsWith('custom_')) {
            return window.getCustomApiInfo?.(id.slice(7))?.name || customFallback || id;
        }
        return sites()[id]?.name || id;
    }

    function isAuthBlocked() {
        if (typeof window !== 'undefined' && typeof window.isUiAuthBlocked === 'function') {
            return Boolean(window.isUiAuthBlocked());
        }
        if (typeof window !== 'undefined' && typeof window.isAuthReadyForApp === 'function') {
            return !window.isAuthReadyForApp();
        }
        return Boolean(
            window.isPasswordRequired?.()
            || (window.isPasswordProtected?.() && !window.isPasswordVerified?.())
        );
    }

    function getBaseOrigin() {
        if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
            return window.location.origin;
        }
        if (typeof location !== 'undefined' && location?.origin && location.origin !== 'null') {
            return location.origin;
        }
        return 'http://localhost';
    }

    function isAdultSource(id) {
        if (String(id || '').startsWith('custom_')) {
            return Boolean(window.getCustomApiInfo?.(String(id).slice(7))?.isAdult);
        }
        return Boolean(sites()[id]?.adult);
    }

    function isYellowFilterOn() {
        if (typeof window.isYellowFilterEnabled === 'function') {
            return window.isYellowFilterEnabled();
        }
        try {
            return localStorage.getItem('yellowFilterEnabled') !== 'false';
        } catch {
            return true;
        }
    }

    function dayOf(time) {
        const date = new Date(time);
        return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    }

    async function withSharedProbeLock(owner, task) {
        while (window.__libretvSourceProbeLock?.promise) {
            try { await window.__libretvSourceProbeLock.promise; } catch { /* ignore */ }
        }
        let release;
        const promise = new Promise(resolve => { release = resolve; });
        const token = { owner, promise, startedAt: Date.now() };
        window.__libretvSourceProbeLock = token;
        try {
            return await task();
        } finally {
            if (window.__libretvSourceProbeLock === token) {
                window.__libretvSourceProbeLock = null;
            }
            release();
        }
    }

    async function fetchWithTimeout(url, options = {}, timeoutMs = 12000, consume = null) {
        const outerSignal = options?.signal || null;
        if (typeof utils()?.linkSignals === 'function') {
            const linked = utils().linkSignals(outerSignal ? [outerSignal] : [], timeoutMs);
            try {
                const response = await fetch(url, {
                    ...options,
                    signal: linked.signal
                });
                if (typeof consume === 'function') {
                    return await consume(response);
                }
                return response;
            } finally {
                linked.cleanup?.();
            }
        }
        const controller = new AbortController();
        const onOuterAbort = () => controller.abort();
        if (outerSignal?.aborted) {
            controller.abort();
        } else {
            outerSignal?.addEventListener?.('abort', onOuterAbort, { once: true });
        }
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetch(url, {
                ...options,
                signal: controller.signal
            });
            if (typeof consume === 'function') {
                return await consume(response);
            }
            return response;
        } finally {
            clearTimeout(timeoutId);
            outerSignal?.removeEventListener?.('abort', onOuterAbort);
        }
    }

    // ---- 1. Manual Diagnostics (diagnostics.html) ----

    function getCustomHealthSourceIds() {
        const customSources = readJson('customAPIs', []);
        if (!Array.isArray(customSources)) return [];
        return customSources
            .map((source, index) => source?.url ? `custom_${index}` : '')
            .filter(Boolean);
    }

    function getHealthSourceIds() {
        return [...Object.keys(sites()), ...getCustomHealthSourceIds()];
    }

    function loadSourceHealthReport() {
        try {
            const raw = localStorage.getItem(SOURCE_HEALTH_STORAGE_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch (error) {
            console.warn('读取源健康报告失败:', error);
            return null;
        }
    }

    function saveSourceHealthReport(report) {
        try {
            localStorage.setItem(SOURCE_HEALTH_STORAGE_KEY, JSON.stringify(report));
            localStorage.setItem(SOURCE_HEALTH_CHECKED_AT_KEY, report.checkedAt || new Date().toISOString());
        } catch (error) {
            console.warn('保存源健康报告失败:', error);
        }
    }

    async function fetchApiJson(path, signal = null) {
        const requestUrl = new URL(path, window.location.origin);
        const hasApiFetch = typeof window !== 'undefined' && Boolean(window.__libretvApiFetchInstalled);
        if (typeof fetch === 'function' && (hasApiFetch || typeof handleApiRequest !== 'function')) {
            const linked = utils().linkSignals(signal ? [signal] : [], 12000);
            try {
                const response = await fetch(requestUrl.href, {
                    headers: { Accept: 'application/json' },
                    signal: linked.signal
                });
                if (!response) {
                    throw new Error('详情请求被密码保护拦截');
                }
                if (response.status === 401) {
                    window.handleAuthExpired?.();
                    await response.body?.cancel?.().catch(() => {});
                    const authError = new Error('登录已过期，请重新验证');
                    authError.status = 401;
                    throw authError;
                }
                if (!response.ok) {
                    await response.body?.cancel?.().catch(() => {});
                    throw new Error(`详情请求失败: ${response.status}`);
                }
                return await response.json();
            } catch (error) {
                if (linked.timedOut?.()) {
                    const timeoutError = new Error('请求超时');
                    timeoutError.name = 'AbortError';
                    throw timeoutError;
                }
                throw error;
            } finally {
                linked.dispose();
            }
        }
        if (typeof handleApiRequest === 'function') {
            return JSON.parse(await handleApiRequest(requestUrl, signal ? { signal } : undefined));
        }
        throw new Error('详情请求接口不可用');
    }

    async function readProbeHead(response, maxBytes = 2048) {
        if (response?.body?.getReader) {
            const reader = response.body.getReader();
            const chunks = [];
            let total = 0;
            try {
                while (total < maxBytes) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    if (!value?.length) continue;
                    const slice = value.subarray(0, maxBytes - total);
                    chunks.push(slice);
                    total += slice.length;
                }
            } finally {
                await reader.cancel().catch(() => {});
            }
            const buffer = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
                buffer.set(chunk, offset);
                offset += chunk.length;
            }
            return new TextDecoder().decode(buffer);
        }
        if (typeof response?.text === 'function') {
            return String(await response.text()).slice(0, maxBytes);
        }
        return '';
    }

    async function probePlayableUrl(url, signal = null) {
        if (!isPlayableMediaUrl(url)) {
            return { ok: false, message: '未返回可播放链接' };
        }

        let isM3u8Target = false;
        try {
            isM3u8Target = /\.m3u8$/i.test(new URL(url, getBaseOrigin()).pathname);
        } catch {
            isM3u8Target = /\.m3u8(?:[?#]|$)/i.test(url);
        }

        try {
            const proxyUrl = window.PROXY_URL || utils()?.resolveAppPath?.('proxy/') || '/proxy/';
            const proxiedUrl = `${proxyUrl}${encodeURIComponent(url)}?probe=1`;
            return await fetchWithTimeout(proxiedUrl, {
                headers: {
                    Range: 'bytes=0-2048',
                    Accept: isM3u8Target ? 'application/vnd.apple.mpegurl,text/plain,*/*' : '*/*'
                },
                ...(signal ? { signal } : {})
            }, 12000, async response => {
                let bodyRead = false;
                try {
                    if (response.status === 401) {
                        window.handleAuthExpired?.();
                        return { ok: false, status: 401, authExpired: true, message: '登录已过期，请重新验证' };
                    }
                    if (!response.ok) {
                        return { ok: false, message: `m3u8 检测失败: ${response.status}` };
                    }

                    const contentType = response.headers?.get?.('Content-Type') || '';
                    if (/text\/html|application\/json/i.test(contentType)) {
                        return { ok: false, message: '播放地址返回了错误页面' };
                    }

                    const isPlaylistType = /mpegurl/i.test(contentType);
                    bodyRead = Boolean(response?.body?.getReader || typeof response?.text === 'function');
                    const head = (await readProbeHead(response, 2048)).replace(/^\uFEFF?\s*/, '');
                    if (/^(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i.test(head)) {
                        return { ok: false, message: '播放地址返回了错误页面' };
                    }

                    if (isM3u8Target || isPlaylistType) {
                        if (!head || !head.startsWith('#EXTM3U')) {
                            return { ok: false, message: 'm3u8 格式无效' };
                        }
                        return { ok: true, message: 'm3u8 可访问' };
                    }

                    const isMediaType = /^(?:video|audio)\/|application\/(?:octet-stream|mp4|vnd\.apple\.mpegurl|x-mpegurl)|mpegurl/i.test(contentType);
                    if (!head.startsWith('#EXTM3U') && !isMediaType) {
                        return { ok: false, message: '响应不是有效的视频流' };
                    }
                    return { ok: true, message: '媒体可访问' };
                } finally {
                    if (!bodyRead) {
                        await response?.body?.cancel?.().catch(() => {});
                    }
                }
            });
        } catch (error) {
            const message = error?.name === 'AbortError' ? 'm3u8 检测超时' : `m3u8 检测失败: ${error?.message || '网络错误'}`;
            return { ok: false, message };
        }
    }

    function finalizeSourceHealthResult(result, startedAt) {
        const passed = [result.searchOk, result.detailOk, result.playableOk].filter(Boolean).length;
        result.successRate = Math.round((passed / 3) * 100);
        result.status = passed === 3 ? 'ok' : passed > 0 ? 'degraded' : 'failed';
        result.latencyMs = Math.round(performance.now() - startedAt);
        return result;
    }

    async function probeSourceHealth(sourceId, signal = null) {
        const startedAt = performance.now();
        const result = {
            id: sourceId,
            name: sourceName(sourceId),
            status: 'failed',
            successRate: 0,
            checkedAt: new Date().toISOString(),
            latencyMs: 0,
            searchOk: false,
            detailOk: false,
            playableOk: false,
            message: '',
            sampleTitle: '',
            sampleUrl: ''
        };

        try {
            let searchResults;
            if (isAdultSource(sourceId)) {
                const context = typeof window.getApiSearchContext === 'function'
                    ? window.getApiSearchContext(sourceId)
                    : (typeof getApiSearchContext === 'function' ? getApiSearchContext(sourceId) : null);
                const fetchJson = typeof window.fetchVodApiJson === 'function'
                    ? window.fetchVodApiJson
                    : (typeof fetchVodApiJson === 'function' ? fetchVodApiJson : null);
                if (context && fetchJson) {
                    const headers = window.API_CONFIG?.search?.headers
                        || (typeof API_CONFIG !== 'undefined' ? API_CONFIG.search?.headers : undefined);
                    const latestUrl = buildVodApiUrl(context.apiBaseUrl, { ac: 'videolist', pg: 1 });
                    const latestData = await fetchJson(latestUrl, headers, signal);
                    if (latestData === null && isAuthBlocked()) {
                        result.authExpired = true;
                        result.message = '登录已过期，请重新验证';
                        return finalizeSourceHealthResult(result, startedAt);
                    }
                    searchResults = Array.isArray(latestData?.list) ? latestData.list : [];
                } else {
                    const fetchLatest = typeof window.fetchLatestByAPI === 'function'
                        ? window.fetchLatestByAPI
                        : (typeof fetchLatestByAPI === 'function' ? fetchLatestByAPI : null);
                    searchResults = fetchLatest ? await fetchLatest(sourceId, 1) : [];
                }
            } else {
                searchResults = await searchByAPIAndKeyWord(sourceId, PROBE_QUERY, { maxPages: 1, ...(signal ? { signal } : {}) });
            }
            if (isAuthBlocked()) {
                window.handleAuthExpired?.();
                result.authExpired = true;
                result.message = '登录已过期，请重新验证';
                return finalizeSourceHealthResult(result, startedAt);
            }
            result.searchOk = Array.isArray(searchResults) && searchResults.length > 0;
            if (!result.searchOk) {
                result.message = '搜索无结果或源不可达';
                return finalizeSourceHealthResult(result, startedAt);
            }

            const sample = searchResults.find(item => item?.vod_id) || searchResults[0];
            result.sampleTitle = sample?.vod_name || sample?.title || '';
            const detailParams = window.getDetailApiParamsForSource?.(sourceId) || '';
            if (!detailParams) {
                result.message = '资源站配置无效或已删除';
                return finalizeSourceHealthResult(result, startedAt);
            }
            const detailPath = utils()?.resolveAppPath?.('api/detail') || '/api/detail';
            const detail = await fetchApiJson(`${detailPath}?id=${encodeURIComponent(sample.vod_id)}${detailParams}&_t=${Date.now()}`, signal);
            const episodes = Array.isArray(detail?.episodes) ? detail.episodes : [];
            result.detailOk = detail?.code === 200 && episodes.length > 0;
            if (!result.detailOk) {
                result.message = detail?.msg || '详情无可播放集数';
                return finalizeSourceHealthResult(result, startedAt);
            }

            result.sampleUrl = episodes.find(isPlayableMediaUrl) || episodes[0] || '';
            const playable = await probePlayableUrl(result.sampleUrl, signal);
            if (playable.authExpired || isAuthBlocked()) {
                result.authExpired = true;
            }
            result.playableOk = playable.ok;
            result.message = playable.message;
            return finalizeSourceHealthResult(result, startedAt);
        } catch (error) {
            if (error?.status === 401 || isAuthBlocked()) {
                result.authExpired = true;
            }
            result.message = error?.name === 'AbortError' ? '检测超时' : (error?.message || '检测失败');
            return finalizeSourceHealthResult(result, startedAt);
        }
    }

    function summarizeSourceHealth(sources) {
        const total = sources.length;
        const ok = sources.filter(item => item.status === 'ok').length;
        const degraded = sources.filter(item => item.status === 'degraded').length;
        const failed = sources.filter(item => item.status === 'failed').length;
        const successRate = total ? Math.round(sources.reduce((sum, item) => sum + item.successRate, 0) / total) : 0;
        return { total, ok, degraded, failed, successRate };
    }

    let manualHealthController = null;

    function cancelSourceHealthCheck() {
        manualHealthController?.abort();
    }

    async function runSourceHealthCheck(sourceIds = getHealthSourceIds()) {
        if (isAuthBlocked()) {
            window.showPasswordModal?.();
            return null;
        }
        const checkedAt = new Date().toISOString();
        const sourceList = Array.from(sourceIds || []);
        const button = document.getElementById('sourceHealthButton');
        if (button) {
            button.disabled = true;
            button.textContent = '检测中...';
        }

        try {
            return await withSharedProbeLock('diagnostics', async () => {
                if (isAuthBlocked()) {
                    window.showPasswordModal?.();
                    return null;
                }
                let authExpired = false;
                const runController = typeof AbortController === 'function' ? new AbortController() : null;
                manualHealthController = runController;
                const triggerAuthAbort = () => {
                    authExpired = true;
                    runController?.abort();
                };
                const rawSources = await utils().mapWithConcurrency(sourceList, SOURCE_HEALTH_CONCURRENCY, async sourceId => {
                    if (authExpired || runController?.signal?.aborted || isAuthBlocked()) {
                        triggerAuthAbort();
                        return null;
                    }
                    const result = await probeSourceHealth(sourceId, runController?.signal || null);
                    if (result?.authExpired || runController?.signal?.aborted || isAuthBlocked()) {
                        if (result?.authExpired || isAuthBlocked()) triggerAuthAbort();
                        return null;
                    }
                    return result;
                }, (_result, _index, completedSources) => {
                    if (authExpired || runController?.signal?.aborted || isAuthBlocked()) {
                        if (isAuthBlocked()) triggerAuthAbort();
                        return;
                    }
                    const validSources = completedSources.filter(Boolean);
                    renderSourceHealthSummary({
                        version: window.SITE_CONFIG?.version || '',
                        checkedAt,
                        sources: validSources,
                        summary: summarizeSourceHealth(validSources)
                    });
                });
                if (authExpired || isAuthBlocked()) {
                    window.showPasswordModal?.();
                    return null;
                }
                if (runController?.signal?.aborted) {
                    return null;
                }
                const sources = rawSources.filter(Boolean);
                const failedSourceIds = sources
                    .filter(source => source?.status === 'failed')
                    .map(source => source.id);
                // Diagnostics only: do not silently mutate selectedAPIs on a single check.
                const disabledSourceIds = [];
                if (failedSourceIds.length > 0 && typeof showToast === 'function') {
                    showToast(`检测到 ${failedSourceIds.length} 个检测失败源，未自动取消勾选（可按需手动调整）`, 'warning');
                }

                const report = {
                    version: window.SITE_CONFIG?.version || '',
                    checkedAt,
                    ttlMs: SOURCE_HEALTH_TTL_MS,
                    sources,
                    failedSourceIds,
                    disabledSourceIds,
                    summary: summarizeSourceHealth(sources)
                };
                saveSourceHealthReport(report);
                renderSourceHealthSummary(report);
                return report;
            });
        } finally {
            manualHealthController = null;
            if (button) {
                button.disabled = false;
                button.textContent = '检测源';
            }
        }
    }

    function formatHealthTime(value) {
        if (!value) return '尚未检测';
        try {
            return new Date(value).toLocaleString('zh-CN', { hour12: false });
        } catch {
            return value;
        }
    }

    function getSourceHealthBadge(status) {
        if (status === 'ok') return '健康';
        if (status === 'degraded') return '部分异常';
        return '失败';
    }

    function renderSourceHealthSummary(report = loadSourceHealthReport()) {
        const summaryEl = document.getElementById('sourceHealthSummary');
        const listEl = document.getElementById('sourceHealthList');
        const timeEl = document.getElementById('sourceHealthLastChecked');

        if (!summaryEl && !listEl && !timeEl) return;

        if (!report || !Array.isArray(report.sources)) {
            if (summaryEl) summaryEl.textContent = '源健康：尚未检测';
            if (timeEl) timeEl.textContent = '最近检测：尚未检测';
            if (listEl) listEl.innerHTML = '';
            return;
        }

        const summary = report.summary || summarizeSourceHealth(report.sources);
        if (summaryEl) {
            const failedHint = summary.failed > 0
                ? `，${summary.failed} 个失败（未自动取消勾选，可按需手动调整）`
                : '';
            summaryEl.textContent = `源健康：${summary.successRate}% 成功，${summary.ok}/${summary.total} 完全可用${failedHint}`;
        }
        if (timeEl) {
            timeEl.textContent = `最近检测：${formatHealthTime(report.checkedAt)}`;
        }
        if (listEl) {
            listEl.innerHTML = report.sources.map(item => `
                <div class="source-health-item source-health-${item.status}">
                    <div class="source-health-row">
                        <span>${escapeHtmlAttr(item.name)}</span>
                        <span>${getSourceHealthBadge(item.status)} · ${item.successRate}%</span>
                    </div>
                    <div class="source-health-message">${escapeHtmlAttr(item.message || '无异常')}</div>
                </div>
            `).join('');
        }
    }

    // ---- 2. Daily Health Autopilot (SourceAutopilot) ----

    function classify(data) {
        if (!data || typeof data !== 'object') return { status: 'failed', reason: UNREACHABLE };
        const list = Array.isArray(data.list) ? data.list : [];
        if (list.some(item => utils().hasPlayableMediaUrl(item?.vod_play_url))) return { status: 'ok', reason: '' };
        if (FORBIDDEN.test(String(data.msg || ''))) return { status: 'forbidden', reason: '已关闭关键词搜索' };
        return { status: 'failed', reason: list.length ? '搜索结果没有可播放地址' : (String(data.msg || '').slice(0, 40) || '搜索无结果') };
    }

    function isOutage(results) {
        const unreachable = results.filter(([, result]) => result.status === 'failed' && result.reason === UNREACHABLE).length;
        return results.length >= 3 && unreachable / results.length >= OUTAGE_SHARE;
    }

    function addEntry(history, id, entry) {
        const list = (history[id] || []).filter(item => item.day !== entry.day);
        list.push(entry);
        return { ...history, [id]: list.slice(-HISTORY_LIMIT) };
    }

    function trailing(list, predicate) {
        let count = 0;
        for (let i = list.length - 1; i >= 0 && predicate(list[i]); i--) count++;
        return count;
    }

    function healthScore(history, id) {
        if (typeof window.SourceRanking?.healthScore === 'function') {
            return window.SourceRanking.healthScore(history, id);
        }
        const recent = (history[id] || []).slice(-5);
        if (!recent.length) return 0;
        const ok = recent.filter(item => item.status === 'ok');
        const okRatio = ok.length / recent.length;
        const latency = ok.length ? ok.reduce((sum, item) => sum + (item.latencyMs || 0), 0) / ok.length : 0;
        return okRatio * 10 - Math.min(latency / 1000, 3);
    }

    function decide({ history, selected, siteMap, state = {}, now = Date.now() }) {
        const selectedSet = new Set(selected);
        const disable = [];
        const enable = [];
        const searchable = selected.filter(id => !siteMap[id]?.adult);
        let remaining = searchable.length;
        for (const id of selected) {
            if (state.kept?.[id]) continue;
            const list = history[id] || [];
            const probeFits = !siteMap[id]?.adult && !id.startsWith('custom_');
            const forbiddenDays = probeFits ? trailing(list, item => item.status === 'forbidden') : 0;
            const failedDays = trailing(list, probeFits
                ? item => item.status === 'failed' || item.status === 'forbidden'
                : item => item.status === 'failed' && item.reason === UNREACHABLE);
            let reason = '';
            if (forbiddenDays >= FORBIDDEN_DAYS_TO_DISABLE) reason = '已关闭关键词搜索';
            else if (failedDays >= FAILED_DAYS_TO_DISABLE) reason = `连续 ${failedDays} 天无法搜索`;
            if (!reason) continue;
            const counts = !siteMap[id]?.adult;
            if (counts && remaining <= 1) continue;
            if (counts) remaining--;
            const family = siteMap[id]?.family;
            const replacement = family && Object.keys(siteMap).find(other => other !== id &&
                siteMap[other].family === family && !selectedSet.has(other) && !enable.includes(other) &&
                (history[other] || []).at(-1)?.status === 'ok');
            disable.push({ id, reason, replacement: replacement || '' });
            if (replacement) {
                enable.push(replacement);
                remaining++;
            }
        }
        const disabledIds = new Set(disable.map(item => item.id));
        const finalSelected = [...selected.filter(id => !disabledIds.has(id)), ...enable];
        const takenFamilies = new Set(finalSelected.map(id => siteMap[id]?.family).filter(Boolean));
        const suggestions = Object.keys(siteMap)
            .filter(id => !siteMap[id].adult && !finalSelected.includes(id))
            .filter(id => !siteMap[id].family || !takenFamilies.has(siteMap[id].family))
            .filter(id => !(now - (state.dismissed?.[id] || 0) < DISMISS_MS))
            .filter(id => !(now - (state.disabled?.[id]?.at || 0) < WEEK_MS))
            .filter(id => trailing(history[id] || [], item => item.status === 'ok') >= HEALTHY_DAYS_TO_SUGGEST)
            .sort((a, b) => healthScore(history, b) - healthScore(history, a))
            .slice(0, 2);
        return { disable, enable, suggestions };
    }

    function speedOf(id, benchmarkResults) {
        if (typeof window.SourceRanking?.speedOf === 'function') {
            return window.SourceRanking.speedOf(id, benchmarkResults);
        }
        const results = benchmarkResults ?? readJson(BENCHMARK_STORE_KEY, {})?.results;
        const result = results?.[id];
        return result?.ok ? Number(result.kbps) || 0 : 0;
    }

    function autopilotScore(id, caches) {
        if (typeof window.SourceRanking?.score === 'function') {
            return window.SourceRanking.score(id, caches);
        }
        const quality = window.LibreExperience?.qualityScore?.(id) || 0;
        const kbps = speedOf(id, caches?.benchmarkResults);
        const speed = kbps > 0 ? Math.min(5, Math.log2(1 + kbps / 128)) : 0;
        const history = caches?.history ?? readJson(HISTORY_KEY, {});
        return healthScore(history, id) + quality + speed;
    }

    function rank(ids) {
        if (typeof window.SourceRanking?.rank === 'function') {
            return window.SourceRanking.rank(ids);
        }
        const caches = {
            history: readJson(HISTORY_KEY, {}),
            benchmarkResults: readJson(BENCHMARK_STORE_KEY, {})?.results || {}
        };
        return [...ids].map((id, index) => ({ id, index, value: autopilotScore(id, caches) }))
            .sort((a, b) => b.value - a.value || a.index - b.index)
            .map(item => item.id);
    }

    async function probeAutopilotSource(id, signal) {
        const context = window.getApiSearchContext?.(id);
        if (!context || signal?.aborted || isAuthBlocked()) return null;
        const started = performance.now();
        let data = null;
        try {
            const url = isAdultSource(id)
                ? buildVodApiUrl(context.apiBaseUrl, { ac: 'videolist', pg: 1 })
                : buildVodApiUrl(context.apiBaseUrl, API_CONFIG.search.path + encodeURIComponent(PROBE_QUERY));
            data = await window.fetchVodApiJson(
                url,
                API_CONFIG.search.headers,
                signal
            );
            if (data === null && isAuthBlocked()) {
                autopilotController?.abort();
                return null;
            }
            if (!signal?.aborted) window.SourceHosts?.learnItems(data?.list);
        } catch {
            if (signal?.aborted || isAuthBlocked()) {
                if (isAuthBlocked()) autopilotController?.abort();
                return null;
            }
            data = null;
        }
        if (signal?.aborted || isAuthBlocked()) return null;
        return { ...classify(data), latencyMs: Math.round(performance.now() - started) };
    }

    function autopilotTargets() {
        const filtered = isYellowFilterOn();
        const selected = currentSelected();
        const builtIn = Object.keys(sites()).filter(id => !sites()[id].adult || (!filtered && selected.includes(id)));
        const custom = selected.filter(id => id.startsWith('custom_'));
        return [...new Set([...builtIn, ...custom])];
    }

    function setSelected(id, on) {
        const next = currentSelected().filter(item => item !== id);
        if (on) next.push(id);
        applySelection(next);
    }

    function renderHealthDots() {
        const history = readJson(HISTORY_KEY, {});
        document.querySelectorAll('[data-health-for]').forEach(dot => {
            const last = (history[dot.dataset.healthFor] || []).at(-1);
            if (!last) return;
            dot.dataset.health = last.status === 'ok' ? 'ok' : last.status === 'forbidden' ? 'failed' : 'degraded';
            dot.title = last.status === 'ok'
                ? `体检正常 · ${last.latencyMs} ms · ${last.day}`
                : `${last.reason || '体检失败'} · ${last.day}`;
        });
    }

    function renderAutopilotNotice() {
        const target = document.getElementById('sourceAutopilotNotice');
        if (!target) return;
        const state = readJson(AUTOPILOT_STATE_KEY, {});
        const now = Date.now();
        target.replaceChildren();
        const addRow = (text, actions) => {
            const row = document.createElement('div');
            row.className = 'source-autopilot-row';
            const label = document.createElement('span');
            label.textContent = text;
            row.appendChild(label);
            for (const [caption, handler] of actions) {
                const button = document.createElement('button');
                button.type = 'button';
                button.textContent = caption;
                button.onclick = event => {
                    event.stopPropagation();
                    handler();
                };
                row.appendChild(button);
            }
            target.appendChild(row);
        };
        const autopilotName = id => sourceName(id, '自定义资源');
        const yellowFiltered = isYellowFilterOn();
        const visibleId = id => !yellowFiltered || !isAdultSource(id);
        for (const [id, info] of Object.entries(state.disabled || {})) {
            if (now - info.at > NOTICE_MS || (!sites()[id] && !id.startsWith('custom_'))) continue;
            if (!visibleId(id)) continue;
            if (currentSelected().includes(id)) continue;
            const replacementText = info.replacement && visibleId(info.replacement)
                ? `，已换用同源的「${autopilotName(info.replacement)}」`
                : '';
            addRow(`已自动停用「${autopilotName(id)}」：${info.reason}${replacementText}`, [
                ['恢复', () => {
                    setSelected(id, true);
                    const latest = readJson(AUTOPILOT_STATE_KEY, {});
                    if (latest.disabled) delete latest.disabled[id];
                    latest.kept = { ...(latest.kept || {}), [id]: Date.now() };
                    writeJson(AUTOPILOT_STATE_KEY, latest);
                    renderAutopilotNotice();
                }],
                ['知道了', () => {
                    const latest = readJson(AUTOPILOT_STATE_KEY, {});
                    if (latest.disabled) delete latest.disabled[id];
                    writeJson(AUTOPILOT_STATE_KEY, latest);
                    renderAutopilotNotice();
                }]
            ]);
        }
        for (const id of state.suggestions || []) {
            if (!sites()[id] || !visibleId(id) || currentSelected().includes(id)) continue;
            addRow(`推荐启用「${autopilotName(id)}」：最近几次体检都正常`, [
                ['启用', () => {
                    setSelected(id, true);
                    const latest = readJson(AUTOPILOT_STATE_KEY, {});
                    latest.suggestions = (latest.suggestions || []).filter(item => item !== id);
                    writeJson(AUTOPILOT_STATE_KEY, latest);
                    renderAutopilotNotice();
                    renderHealthDots();
                }],
                ['忽略', () => {
                    const latest = readJson(AUTOPILOT_STATE_KEY, {});
                    latest.dismissed = { ...(latest.dismissed || {}), [id]: Date.now() };
                    latest.suggestions = (latest.suggestions || []).filter(item => item !== id);
                    writeJson(AUTOPILOT_STATE_KEY, latest);
                    renderAutopilotNotice();
                }]
            ]);
        }
        target.hidden = !target.childElementCount;
    }

    let autopilotController = null;

    function cancelAutopilot() {
        autopilotController?.abort();
    }

    function applyAutopilotResults(results) {
        if (!results.length || isOutage(results)) return null;
        const day = dayOf(Date.now());
        let history = readJson(HISTORY_KEY, {});
        for (const [id, result] of results) history = addEntry(history, id, { day, ...result });
        for (const id of Object.keys(history)) if (!sites()[id] && !id.startsWith('custom_')) delete history[id];
        writeJson(HISTORY_KEY, history);

        const fresh = readJson(AUTOPILOT_STATE_KEY, {});
        const outcome = decide({ history, selected: currentSelected(), siteMap: sites(), state: fresh });
        fresh.lastRunAt = Date.now();
        fresh.disabled = fresh.disabled || {};
        if (outcome.disable.length || outcome.enable.length) {
            const disabledSet = new Set(outcome.disable.map(item => item.id));
            const next = currentSelected().filter(id => !disabledSet.has(id));
            for (const id of outcome.enable) {
                if (!next.includes(id)) next.push(id);
            }
            applySelection(next);
        }
        for (const item of outcome.disable) {
            fresh.disabled[item.id] = { at: Date.now(), reason: item.reason, replacement: item.replacement };
        }
        const newSuggestions = outcome.suggestions.filter(id => !(fresh.suggestions || []).includes(id));
        fresh.suggestions = outcome.suggestions;
        writeJson(AUTOPILOT_STATE_KEY, fresh);

        if (typeof window.showToast === 'function') {
            for (const item of outcome.disable) {
                window.showToast(`已自动停用「${sourceName(item.id)}」：${item.reason}${item.replacement ? `，改用同源的「${sourceName(item.replacement)}」` : ''}`, 'warning');
            }
            if (newSuggestions.length) {
                window.showToast(`发现可用的资源站「${newSuggestions.map(sourceName).join('」「')}」，可在设置中启用`, 'info');
            }
        }
        renderHealthDots();
        renderAutopilotNotice();
        return { history, ...outcome };
    }

    function syncHistoryFromBenchmark(benchmarkResults) {
        if (!benchmarkResults || typeof benchmarkResults !== 'object') return false;
        const entries = [];
        for (const [id, result] of Object.entries(benchmarkResults)) {
            if (!result || result.reason === '配置无效') continue;
            if (!sites()[id] && !id.startsWith('custom_')) continue;
            const latencyMs = Math.round(Number(result.searchMs || result.latencyMs || 0));
            if (result.ok) {
                entries.push([id, { status: 'ok', reason: '', latencyMs }]);
            } else if (result.searchOk) {
                entries.push([id, { status: 'degraded', reason: result.reason || '视频加载失败', latencyMs }]);
            } else if (result.healthStatus === 'forbidden') {
                entries.push([id, { status: 'forbidden', reason: '已关闭关键词搜索', latencyMs }]);
            } else if (result.reason === UNREACHABLE) {
                entries.push([id, { status: 'failed', reason: UNREACHABLE, latencyMs }]);
            } else {
                entries.push([id, { status: 'failed', reason: result.reason || '搜索无结果', latencyMs }]);
            }
        }
        return Boolean(applyAutopilotResults(entries));
    }

    async function runAutopilot({ force = false } = {}) {
        const initialState = readJson(AUTOPILOT_STATE_KEY, {});
        if (!force && Date.now() - (initialState.lastRunAt || 0) < AUTOPILOT_INTERVAL_MS) return null;
        if (navigator.onLine === false || isAuthBlocked()) return null;

        return withSharedProbeLock('autopilot', async () => {
            const state = readJson(AUTOPILOT_STATE_KEY, {});
            if (!force && Date.now() - (state.lastRunAt || 0) < AUTOPILOT_INTERVAL_MS) return null;
            if (navigator.onLine === false || isAuthBlocked()) return null;

            const controller = new AbortController();
            autopilotController = controller;
            try {
                const targets = autopilotTargets();
                const results = [];
                await utils().mapWithConcurrency(targets, AUTOPILOT_CONCURRENCY, async id => {
                    if (controller.signal.aborted || isAuthBlocked()) {
                        controller.abort();
                        return;
                    }
                    const result = await probeAutopilotSource(id, controller.signal);
                    if (controller.signal.aborted || isAuthBlocked()) {
                        controller.abort();
                        return;
                    }
                    if (result) results.push([id, result]);
                });
                if (controller.signal.aborted || isAuthBlocked()) return null;
                return applyAutopilotResults(results);
            } finally {
                if (autopilotController === controller) autopilotController = null;
            }
        });
    }

    // ---- 3. Throughput Benchmark (SourceBenchmark) ----

    function firstEpisodeUrl(playUrl) {
        for (const group of String(playUrl || '').split('$$$')) {
            for (const episode of group.split('#')) {
                const url = episode.split('$').pop().trim();
                if (url && !/\s/.test(url) && isPlayableMediaUrl(url)) return url;
            }
        }
        return '';
    }

    function speedScore(result) {
        if (!result?.ok) return -1;
        if (result.kbps > 0) return 1e6 + result.kbps;
        return Math.max(0, 1e5 - (result.searchMs || 0));
    }

    function choose({ results, siteMap, selected, pick = BENCHMARK_PICK, adultPick = BENCHMARK_ADULT_PICK }) {
        const known = Object.keys(results).filter(id => siteMap[id]);
        const playable = known.filter(id => results[id]?.ok)
            .sort((a, b) => speedScore(results[b]) - speedScore(results[a]));
        const searchable = known.filter(id => !results[id]?.ok && results[id]?.searchOk)
            .sort((a, b) => (results[a].searchMs || 0) - (results[b].searchMs || 0));
        const take = (ids, limit, families = new Set(), picked = []) => {
            for (const id of ids) {
                if (picked.length >= limit) break;
                const family = siteMap[id].family;
                if (picked.includes(id) || (family && families.has(family))) continue;
                if (family) families.add(family);
                picked.push(id);
            }
            return picked;
        };
        const pickGroup = (adult, limit) => {
            const filter = id => Boolean(siteMap[id].adult) === adult;
            const families = new Set();
            const picked = take(playable.filter(filter), limit, families);
            if (picked.length < MIN_PLAYABLE) take(searchable.filter(filter), limit, families, picked);
            return picked;
        };
        const probedNormal = known.some(id => !siteMap[id].adult);
        const probedAdult = known.some(id => Boolean(siteMap[id].adult));
        const normal = probedNormal ? pickGroup(false, pick) : selected.filter(id => siteMap[id] && !siteMap[id].adult);
        const hadAdult = selected.some(id => siteMap[id]?.adult);
        const adult = hadAdult
            ? (probedAdult ? pickGroup(true, adultPick) : selected.filter(id => siteMap[id]?.adult))
            : [];
        const custom = selected.filter(id => id.startsWith('custom_'));
        if (probedNormal && !normal.length) return { selected: [...selected], added: [], removed: [], changed: false };
        if (!probedNormal && !probedAdult) return { selected: [...selected], added: [], removed: [], changed: false };
        const next = [...normal, ...adult, ...custom];
        const added = next.filter(id => !selected.includes(id));
        const removed = selected.filter(id => !next.includes(id));
        return { selected: next, added, removed, changed: Boolean(added.length || removed.length) };
    }

    function weeklySwaps({ results, siteMap, selected, kept = {} }) {
        const swaps = [];
        const next = [...selected];
        const taken = new Set(next.map(id => siteMap[id]?.family).filter(Boolean));
        for (const id of selected) {
            if (kept?.[id]) continue;
            const site = siteMap[id];
            const own = results[id];
            if (!site || !own) continue;
            const candidates = Object.keys(results)
                .filter(other => siteMap[other] && !next.includes(other) && Boolean(siteMap[other].adult) === Boolean(site.adult))
                .filter(other => results[other]?.ok)
                .filter(other => !siteMap[other].family || siteMap[other].family === site.family || !taken.has(siteMap[other].family))
                .sort((a, b) => speedScore(results[b]) - speedScore(results[a]));
            const best = candidates[0];
            if (!best) continue;
            const failed = !own.ok;
            const slow = own.ok && own.kbps > 0 && results[best].kbps > own.kbps * SLOW_RATIO;
            if (!failed && !slow) continue;
            next.splice(next.indexOf(id), 1, best);
            if (site.family && !next.some(item => siteMap[item]?.family === site.family)) {
                taken.delete(site.family);
            }
            if (siteMap[best].family) taken.add(siteMap[best].family);
            swaps.push({ from: id, to: best, reason: failed ? '已无法使用' : '明显变慢' });
        }
        return { selected: next, swaps };
    }

    function isOutageResults(results, siteMap) {
        const entries = Object.values(results || {});
        if (!entries.length) return true;
        const unreachable = entries.filter(result => !result?.ok && result?.reason === UNREACHABLE).length;
        if (entries.length >= 3 && unreachable / entries.length >= OUTAGE_SHARE) return true;
        return !Object.keys(results || {}).some(id => {
            const site = siteMap[id];
            const result = results[id];
            return site && !site.adult && (result?.ok || result?.searchOk);
        });
    }

    function savingData() {
        const connection = navigator.connection || {};
        return Boolean(connection.saveData) || connection.type === 'cellular';
    }

    function linkBenchmarkSignal(outerSignal, timeoutMs) {
        return utils().linkSignals(outerSignal, timeoutMs);
    }

    async function probeBenchmarkSource(id, { signal, light }) {
        const startedAt = performance.now();
        const context = window.getApiSearchContext?.(id);
        if (!context) return { ok: false, reason: '配置无效', at: Date.now() };
        let episodeUrl = '';
        let searchMs = 0;
        let lastForbidden = false;
        try {
            const queries = isAdultSource(id) ? [null] : BENCHMARK_PROBE_QUERIES;
            for (const query of queries) {
                if (signal?.aborted || isAuthBlocked()) {
                    benchmarkAbortController?.abort();
                    const authErr = new Error('aborted');
                    if (isAuthBlocked()) authErr.authExpired = true;
                    throw authErr;
                }
                const url = query === null
                    ? buildVodApiUrl(context.apiBaseUrl, { ac: 'videolist', pg: 1 })
                    : buildVodApiUrl(context.apiBaseUrl, API_CONFIG.search.path + encodeURIComponent(query));
                const linked = linkBenchmarkSignal(signal, BENCHMARK_PROBE_TIMEOUT_MS);
                let data;
                try {
                    data = await window.fetchVodApiJson(url, API_CONFIG.search.headers, linked.signal);
                } finally {
                    linked.dispose();
                }
                searchMs = Math.round(performance.now() - startedAt);
                if (data === null) {
                    if (isAuthBlocked()) {
                        benchmarkAbortController?.abort();
                        const authErr = new Error('auth_expired');
                        authErr.authExpired = true;
                        throw authErr;
                    }
                    if (signal?.aborted) throw new Error('aborted');
                    return { ok: false, reason: UNREACHABLE, at: Date.now() };
                }
                window.SourceHosts?.learnItems?.(data?.list);
                for (const item of Array.isArray(data?.list) ? data.list : []) {
                    episodeUrl = firstEpisodeUrl(item?.vod_play_url);
                    if (episodeUrl) break;
                }
                if (episodeUrl) break;
                lastForbidden = FORBIDDEN.test(String(data?.msg || ''));
            }
        } catch (error) {
            if (error?.authExpired || isAuthBlocked()) {
                benchmarkAbortController?.abort();
                if (error?.authExpired) throw error;
                const authErr = new Error('auth_expired');
                authErr.authExpired = true;
                throw authErr;
            }
            if (signal?.aborted) throw error;
            return { ok: false, reason: UNREACHABLE, at: Date.now() };
        }
        if (!episodeUrl) {
            return lastForbidden
                ? { ok: false, reason: '已关闭关键词搜索', healthStatus: 'forbidden', searchMs, at: Date.now() }
                : { ok: false, reason: '搜不到可播放的视频', searchMs, at: Date.now() };
        }
        if (light || !window.SourceSpeed?.probeEpisodeUrl) return { ok: true, searchOk: true, searchMs, kbps: 0, at: Date.now() };
        try {
            const speed = await window.SourceSpeed.probeEpisodeUrl(episodeUrl, { signal, quick: true });
            return { ok: true, searchOk: true, searchMs, kbps: speed.kbps, latencyMs: speed.latencyMs, transport: speed.transport, at: Date.now() };
        } catch (error) {
            if (isAuthBlocked()) {
                benchmarkAbortController?.abort();
                const authErr = new Error('auth_expired');
                authErr.authExpired = true;
                throw authErr;
            }
            if (signal?.aborted) throw error;
            return { ok: false, searchOk: true, reason: '视频加载失败', searchMs, at: Date.now() };
        }
    }

    function benchmarkTargetIds() {
        const siteMap = sites();
        const selected = currentSelected();
        const hadAdult = !isYellowFilterOn() && selected.some(id => siteMap[id]?.adult);
        return Object.keys(siteMap).filter(id => !siteMap[id].adult || hadAdult);
    }

    let benchmarkRunning = null;
    let benchmarkRunningMode = null;
    let benchmarkAbortController = null;
    let benchmarkProgress = null;
    let benchmarkButtonAttached = false;
    const benchmarkProgressListeners = new Set();

    function emitBenchmarkProgress(progress) {
        benchmarkProgress = progress;
        for (const listener of benchmarkProgressListeners) {
            try { listener(progress); } catch { /* ignore listener errors */ }
        }
    }

    function cancelBenchmark() {
        benchmarkAbortController?.abort();
    }

    async function benchmark({ ids = benchmarkTargetIds(), onProgress, signal, light = savingData() } = {}) {
        const results = {};
        let done = 0;
        if (!signal?.aborted) onProgress?.({ done: 0, total: ids.length });
        await utils().mapWithConcurrency(ids, BENCHMARK_SEARCH_CONCURRENCY, async id => {
            if (signal?.aborted || isAuthBlocked()) {
                benchmarkAbortController?.abort();
                return;
            }
            try {
                results[id] = await probeBenchmarkSource(id, { signal, light });
            } catch (error) {
                if (error?.authExpired || isAuthBlocked()) benchmarkAbortController?.abort();
                return;
            }
            if (signal?.aborted || isAuthBlocked()) return;
            done++;
            onProgress?.({ done, total: ids.length, id, result: results[id] });
        });
        return { results, light };
    }

    function formatSpeed(result) {
        if (!result?.ok) return result?.reason || '不可用';
        if (result.kbps > 0) return result.kbps >= 1024 ? `${(result.kbps / 1024).toFixed(1)} MB/s` : `${result.kbps} KB/s`;
        return `可用 · 搜索 ${(result.searchMs / 1000).toFixed(1)} 秒`;
    }

    async function optimize({ mode = 'manual', onProgress } = {}) {
        if (typeof onProgress === 'function') {
            benchmarkProgressListeners.add(onProgress);
        }
        try {
            while (benchmarkRunning) {
                if (mode === 'manual' && benchmarkRunningMode === 'weekly') {
                    const prevRun = benchmarkRunning;
                    benchmarkAbortController?.abort();
                    try { await prevRun; } catch { /* ignore */ }
                    continue;
                }
                if (benchmarkProgress) {
                    try { onProgress?.(benchmarkProgress); } catch { /* ignore */ }
                }
                return await benchmarkRunning;
            }
            if (isAuthBlocked()) {
                return { selected: currentSelected(), added: [], removed: [], changed: false, mode, results: {}, light: savingData() };
            }
            if (mode === 'manual' && autopilotController) {
                autopilotController.abort();
            }
            const controller = new AbortController();
            benchmarkRunningMode = mode;
            benchmarkAbortController = controller;
            const runPromise = withSharedProbeLock('benchmark', async () => {
                if (isAuthBlocked() || controller.signal.aborted) {
                    return { selected: currentSelected(), added: [], removed: [], changed: false, swaps: [], aborted: controller.signal.aborted, mode, results: {}, light: savingData() };
                }
                const before = currentSelected();
                const { results, light } = await benchmark({ signal: controller.signal, onProgress: emitBenchmarkProgress });
                if (controller.signal.aborted || isAuthBlocked()) {
                    return { selected: [...before], added: [], removed: [], changed: false, swaps: [], aborted: true, mode, results, light };
                }
                const siteMap = sites();
                if (isOutageResults(results, siteMap)) {
                    const outageOutcome = { selected: [...before], added: [], removed: [], changed: false, swaps: [], outage: true, mode };
                    renderBenchmarkNotice(outageOutcome, mode);
                    return { ...outageOutcome, results, light };
                }
                const store = { at: Date.now(), light, results, mode };
                let outcome;
                if (mode === 'weekly') {
                    const kept = readJson(AUTOPILOT_STATE_KEY, {})?.kept || {};
                    const { selected, swaps } = weeklySwaps({ results, siteMap, selected: before, kept });
                    outcome = { selected, added: swaps.map(s => s.to), removed: swaps.map(s => s.from), changed: swaps.length > 0, swaps, mode };
                } else {
                    outcome = { ...choose({ results, siteMap, selected: before }), mode };
                }
                store.undo = outcome.changed
                    ? { selected: before, at: Date.now(), added: outcome.added, removed: outcome.removed }
                    : readJson(BENCHMARK_STORE_KEY, {})?.undo || null;
                writeJson(BENCHMARK_STORE_KEY, store);
                if (outcome.changed) applySelection(outcome.selected);
                renderBenchmarkNotice(outcome, mode);
                return { ...outcome, results, light };
            });
            benchmarkRunning = runPromise;
            try {
                return await runPromise;
            } finally {
                if (benchmarkRunning === runPromise) {
                    benchmarkRunning = null;
                    benchmarkRunningMode = null;
                    benchmarkAbortController = null;
                    benchmarkProgress = null;
                }
            }
        } finally {
            if (typeof onProgress === 'function') {
                benchmarkProgressListeners.delete(onProgress);
            }
        }
    }

    function undo() {
        const store = readJson(BENCHMARK_STORE_KEY, {});
        if (!store?.undo?.selected) return false;
        applySelection(store.undo.selected);
        store.undo = null;
        writeJson(BENCHMARK_STORE_KEY, store);
        renderBenchmarkNotice(null);
        return true;
    }

    function qualityOf(id) {
        const benchmarkResults = readJson(BENCHMARK_STORE_KEY, {})?.results || {};
        const result = benchmarkResults[id];
        const health = autopilotScore(id, { benchmarkResults, history: readJson(HISTORY_KEY, {}) });
        if (result && !result.ok) return -1000 + health;
        return (result?.kbps > 0 ? Math.log2(1 + result.kbps) * 10 : 0) + health;
    }

    function summaryText(outcome, mode) {
        if (!outcome || outcome.aborted) return '';
        if (outcome.outage) return mode === 'weekly' ? '' : '当前网络异常，未覆盖原有测速记录。';
        const siteMap = sites();
        const yellowFiltered = isYellowFilterOn();
        const visibleId = id => !yellowFiltered || !siteMap[id]?.adult;
        if (mode === 'weekly') {
            const swaps = (outcome.swaps || []).filter(s => visibleId(s.from) && visibleId(s.to));
            if (!swaps.length) return '';
            return `每周测速：${swaps.map(s => `「${sourceName(s.from)}」${s.reason}，已换成「${sourceName(s.to)}」`).join('；')}。`;
        }
        if (!outcome.changed) return '测速完成，当前选择已经是最快的组合。';
        const added = (outcome.added || []).filter(visibleId).map(sourceName).join('、');
        const removed = (outcome.removed || []).filter(visibleId).map(sourceName).join('、');
        if (!added && !removed) return '测速完成，当前选择已经是最快的组合。';
        const lead = mode === 'first-run' ? '已按你的网络选好最快的资源站' : '已选上最快的资源站';
        return `${lead}${added ? `：新增 ${added}` : ''}${removed ? `；取消 ${removed}` : ''}。`;
    }

    function renderBenchmarkNotice(outcome, mode) {
        const box = document.getElementById('sourceBenchmarkResult');
        if (!box) return;
        const store = readJson(BENCHMARK_STORE_KEY, {});
        const text = summaryText(outcome, mode);
        const siteMap = sites();
        const yellowFiltered = isYellowFilterOn();
        const rows = Object.entries(store?.results || {})
            .filter(([id]) => siteMap[id] && (!yellowFiltered || !siteMap[id].adult))
            .sort(([a, ra], [b, rb]) => speedScore(rb) - speedScore(ra) || sourceName(a).localeCompare(sourceName(b)))
            .map(([id, result]) => {
                const picked = currentSelected().includes(id);
                return `<li class="${result.ok ? '' : 'is-failed'}${picked ? ' is-picked' : ''}"><span>${picked ? '✓ ' : ''}${escapeHtmlAttr(sourceName(id))}</span><span>${escapeHtmlAttr(formatSpeed(result))}</span></li>`;
            }).join('');
        const when = store?.at ? new Date(store.at).toLocaleString() : '';
        box.innerHTML = `
            ${text ? `<p class="source-benchmark-summary">${escapeHtmlAttr(text)}</p>` : ''}
            ${store?.undo?.selected ? '<button type="button" class="lt-btn lt-btn-sm source-benchmark-undo">撤销这次调整</button>' : ''}
            ${rows ? `<details class="source-benchmark-details"><summary>各资源站测速结果${when ? `（${escapeHtmlAttr(when)}${store.light ? '，省流模式未测下载速度' : ''}）` : ''}</summary><ul>${rows}</ul></details>` : ''}`;
        box.hidden = !box.innerHTML.trim();
        box.querySelector('.source-benchmark-undo')?.addEventListener('click', event => {
            event.stopPropagation();
            if (undo()) window.showToast?.('已恢复到调整前的资源站选择', 'info');
        });
        if (outcome?.changed && mode !== 'manual' && text) window.showToast?.(text, 'success');
    }

    async function runBenchmarkFromButton(button) {
        if (benchmarkButtonAttached) return;
        if (isAuthBlocked()) {
            window.showPasswordModal?.();
            return;
        }
        const label = button.dataset.defaultLabel || button.textContent;
        button.dataset.defaultLabel = label;
        const initialProgress = benchmarkProgress || { done: 0, total: benchmarkTargetIds().length };
        benchmarkButtonAttached = true;
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        button.textContent = `正在测速 ${initialProgress.done}/${initialProgress.total}…`;
        try {
            const outcome = await optimize({
                mode: 'manual',
                onProgress: ({ done, total }) => { button.textContent = `正在测速 ${done}/${total}…`; }
            });
            if (!outcome?.aborted && !isAuthBlocked()) {
                window.showToast?.(summaryText(outcome, 'manual') || '测速完成', outcome?.changed ? 'success' : 'info');
            }
        } catch (error) {
            window.showToast?.(`测速失败：${error.message}`, 'error');
        } finally {
            benchmarkButtonAttached = false;
            button.disabled = false;
            button.removeAttribute('aria-busy');
            button.textContent = label;
        }
    }

    // ---- 4. Single Startup Scheduler ----

    let automaticScheduled = false;

    function scheduleAutomatic() {
        if (automaticScheduled || !document.getElementById('apiCheckboxes')) return;
        automaticScheduled = true;
        let timerQueued = false;
        const queueRun = () => {
            if (timerQueued) return;
            timerQueued = true;
            setTimeout(() => {
                if (navigator.onLine === false || isAuthBlocked()) return;
                const store = readJson(BENCHMARK_STORE_KEY, null);
                const benchmarkTask = !store?.at
                    ? optimize({ mode: 'first-run' }).catch(error => {
                        console.warn('自动优选失败:', error);
                        return null;
                    })
                    : Date.now() - store.at > WEEK_MS
                        ? optimize({ mode: 'weekly' }).catch(error => {
                            console.warn('每周测速失败:', error);
                            return null;
                        })
                        : Promise.resolve(null);
                void benchmarkTask.then(outcome => {
                    if (navigator.onLine === false || isAuthBlocked()) return;
                    if (outcome && !outcome.aborted && !outcome.outage && syncHistoryFromBenchmark(outcome.results)) {
                        return;
                    }
                    void runAutopilot().catch(error => console.warn('资源站自动体检失败:', error));
                });
            }, FIRST_RUN_DELAY_MS);
        };
        if (typeof window.whenAuthReady === 'function') {
            window.whenAuthReady(queueRun);
        } else {
            queueRun();
        }
    }

    function start() {
        renderSourceHealthSummary();
        const button = document.getElementById('sourceBenchmarkButton');
        button?.addEventListener('click', () => runBenchmarkFromButton(button));
        renderHealthDots();
        renderAutopilotNotice();
        renderBenchmarkNotice(null);
        scheduleAutomatic();
    }

    if (document.readyState === 'loading' || !document.readyState) {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }

    window.SOURCE_HEALTH_STORAGE_KEY = SOURCE_HEALTH_STORAGE_KEY;
    window.SOURCE_HEALTH_CONCURRENCY = SOURCE_HEALTH_CONCURRENCY;
    window.loadSourceHealthReport = loadSourceHealthReport;
    window.saveSourceHealthReport = saveSourceHealthReport;
    window.getHealthSourceIds = getHealthSourceIds;
    window.probeSourceHealth = probeSourceHealth;
    window.runSourceHealthCheck = runSourceHealthCheck;
    window.renderSourceHealthSummary = renderSourceHealthSummary;
    window.isPlayableMediaUrl = isPlayableMediaUrl;

    window.SourceHealth = {
        STORAGE_KEY: SOURCE_HEALTH_STORAGE_KEY,
        CONCURRENCY: SOURCE_HEALTH_CONCURRENCY,
        loadReport: loadSourceHealthReport,
        saveReport: saveSourceHealthReport,
        getSourceIds: getHealthSourceIds,
        probe: probeSourceHealth,
        run: runSourceHealthCheck,
        cancel: cancelSourceHealthCheck,
        renderSummary: renderSourceHealthSummary,
        isPlayableMediaUrl
    };
    window.SourceAutopilot = {
        run: runAutopilot,
        cancel: cancelAutopilot,
        rank,
        score: autopilotScore,
        renderHealthDots,
        renderNotice: renderAutopilotNotice,
        logic: { classify, addEntry, healthScore, decide, dayOf, isOutage }
    };
    window.SourceBenchmark = {
        optimize,
        cancel: cancelBenchmark,
        undo,
        renderNotice: renderBenchmarkNotice,
        speedOf,
        qualityOf,
        formatSpeed,
        logic: { firstEpisodeUrl, speedScore, choose, weeklySwaps, isOutageResults }
    };
})();
