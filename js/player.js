// 本地设置损坏时回到默认值，不能让播放页脚本因此中断
function readStoredList(key, fallback) {
    try {
        const value = JSON.parse(localStorage.getItem(key) || 'null');
        return Array.isArray(value) ? value : fallback;
    } catch (error) {
        return fallback;
    }
}

function resolvePlayerAppPath(relPath = '') {
    const clean = String(relPath || '').replace(/^\/+/, '');
    if (typeof window !== 'undefined' && typeof window.SourceUtils?.resolveAppPath === 'function') {
        return window.SourceUtils.resolveAppPath(clean);
    }
    const href = (typeof window !== 'undefined' && window.location?.href)
        || (typeof location !== 'undefined' && location?.href)
        || '';
    if (href) {
        try {
            const url = new URL(clean || './', href);
            return url.pathname + url.search + url.hash;
        } catch {}
    }
    return `/${clean}`;
}

function getSourceDisplayName(sourceCode, fallback = '', customApis = null) {
    const code = String(sourceCode || '');
    if (!code) return fallback;
    const apiSites = (typeof window !== 'undefined' && window.API_SITES)
        ? window.API_SITES
        : (typeof API_SITES !== 'undefined' ? API_SITES : {});
    if (apiSites[code]?.name) return apiSites[code].name;
    if (code.startsWith('custom_')) {
        const customIndex = parseInt(code.slice(7), 10);
        if (Number.isInteger(customIndex) && customIndex >= 0) {
            const stored = Array.isArray(customApis) ? customApis : readStoredList('customAPIs', []);
            if (stored[customIndex]?.name) return stored[customIndex].name;
            const info = !Array.isArray(customApis) && typeof window !== 'undefined' && typeof window.getCustomApiInfo === 'function'
                ? window.getCustomApiInfo(customIndex)
                : null;
            if (info?.name) return info.name;
            if (stored[customIndex] || info) return '自定义资源';
        }
    }
    return fallback;
}

// 顶栏搜索：跳到首页的搜索结果（首页会把 ?s= 规范成 /s=）
function submitPlayerSearch(event) {
    event?.preventDefault();
    const input = document.getElementById('playerSearchInput');
    const query = (input?.value || '').trim();
    if (!query) {
        input?.focus();
        return false;
    }
    window.location.href = `${resolvePlayerAppPath('')}?s=${encodeURIComponent(query)}`;
    return false;
}

// 窄屏上搜索框默认收起，点放大镜展开（覆盖标题），失焦且没输入内容时收回
function togglePlayerSearch(open) {
    const header = document.querySelector('.lt-player-topbar');
    const input = document.getElementById('playerSearchInput');
    if (!header || !input) return;
    header.classList.toggle('is-searching', open);
    if (open) {
        input.focus();
        input.addEventListener('blur', () => {
            if (!input.value.trim()) header.classList.remove('is-searching');
        }, { once: true });
    }
}

function sameOriginUrl(value) {
    if (!value) return '';
    let candidate = String(value);
    // 旧链接里的 returnUrl 可能被多编码了一层（http%3A%2F%2F… 或 %2F…）
    if (/^(https?%3A|%2F)/i.test(candidate)) {
        try { candidate = decodeURIComponent(candidate); } catch (e) { return ''; }
    }
    try {
        const url = new URL(candidate, window.location.origin);
        return url.origin === window.location.origin && (url.protocol === 'http:' || url.protocol === 'https:') ? url.href : '';
    } catch (e) {
        return '';
    }
}

function safeReturnPageUrl(value) {
    const safe = sameOriginUrl(value);
    if (!safe) return '';
    try {
        const pathname = new URL(safe).pathname;
        if (/\/(?:player|watch)(?:\.html)?\/?$/i.test(pathname)) {
            return '';
        }
    } catch (e) {
        return '';
    }
    return safe;
}

// 改进返回功能
function goBack(event) {
    // 防止默认链接行为
    if (event) event.preventDefault();
    
    // 1. 优先检查URL参数中的returnUrl
    const urlParams = new URLSearchParams(window.location.search);
    const returnUrl = urlParams.get('returnUrl');
    
    // 只接受本站非播放器地址：javascript: 链接、外站地址或播放器循环页都不能借「返回」打开
    const safeReturnUrl = safeReturnPageUrl(returnUrl);
    if (safeReturnUrl) {
        window.location.href = safeReturnUrl;
        return;
    }
    
    // 2. 检查localStorage中保存的lastPageUrl
    const lastPageUrl = safeReturnPageUrl(localStorage.getItem('lastPageUrl'));
    if (lastPageUrl && lastPageUrl !== window.location.href) {
        window.location.href = lastPageUrl;
        return;
    }
    
    // 3. 检查是否是从搜索页面进入的播放器
    const referrer = document.referrer;
    const safeReferrer = sameOriginUrl(referrer);
    
    // 检查 referrer 是否包含搜索参数（仅允许同源地址，防止开放重定向）
    if (safeReferrer && (safeReferrer.includes('/s=') || safeReferrer.includes('?s='))) {
        // 如果是从搜索页面来的，返回到搜索页面
        window.location.href = safeReferrer;
        return;
    }
    
    // 4. 无法确定上一页，则返回首页
    if (!referrer || referrer === '') {
        window.location.href = resolvePlayerAppPath('');
        return;
    }
    
    // 5. 以上都不满足，使用默认行为：返回上一页
    window.history.back();
}

// 页面加载时保存当前URL到localStorage，作为返回目标
window.addEventListener('load', function () {
    // 保存前一页面URL（仅保留同源且非播放器页面，防止换源后「上一页」跳回失效源）
    const safeReferrer = safeReturnPageUrl(document.referrer);
    if (safeReferrer && safeReferrer !== window.location.href) {
        localStorage.setItem('lastPageUrl', safeReferrer);
    }
});


// =================================
// ============== PLAYER ==========
// =================================
// 全局变量
let currentVideoTitle = '';
let currentEpisodeIndex = 0;
let art = null; // 用于 ArtPlayer 实例
let currentHls = null; // 跟踪当前HLS实例
let currentEpisodes = [];
let currentEpisodeNames = [];
let episodesReversed = false;
let autoplayEnabled = true; // 默认开启自动连播
let videoHasEnded = false; // 跟踪视频是否已经自然结束
let shortcutHintTimeout = null; // 用于控制快捷键提示显示时间
let adFilteringEnabled = true; // 默认开启广告过滤
let progressSaveInterval = null; // 定期保存进度的计时器
let currentVideoUrl = ''; // 记录当前实际的视频URL
let playbackRestoreApplied = false; // 防止同一视频重复恢复进度
let autoplayMutedNoticeShown = false; // 防止自动播放静音提示刷屏
let autoplayMutedNoticeCleanup = null; // 自动播放静音提示事件清理器
let previewVideo = null; // 进度条预览使用的独立视频元素
let previewHls = null; // 进度条预览使用的独立 HLS 实例
let progressPreviewEl = null; // 进度条预览浮层
let progressPreviewCleanup = null; // 进度条预览事件清理器
let progressPreviewSeekTimer = null; // 进度条预览 seek 节流
let progressPreviewStartTimer = null; // 进度条悬停防抖（200ms 后再启动预览媒体）
let progressPreviewDestroyTimer = null; // 延迟销毁预览资源
let progressPreviewVideoCleanup = null; // 预览 video 事件清理器
let progressPreviewFailedUrl = ''; // 当前已失败降级为纯时间气泡的视频 URL
let playerSurfaceCleanup = null; // 播放器画面点击事件清理器
let mobileFullscreenInteraction = null;
let playerTopActionsEl = null; // 播放器顶部浮动按钮容器
let playerControlDensityCleanup = null; // 播放器控制栏密度事件清理器
let castAvailabilityCleanup = null; // 投屏可用性监听清理器
let castAvailabilityVideo = null; // 当前已绑定投屏可用性检测的 video 元素
let hlsVideoListenersCleanup = null; // 当前 HLS 实例绑定在 video 上的事件清理器
let interruptedSeekCleanup = null; // MP4/原生中断重试的 loadedmetadata seek 清理器
let danmakuCleanup = null; // 弹幕 resize/fullscreen 监听清理器
let saveHistoryTimer = null; // 延迟保存观看历史计时器
let playNextTimer = null; // 播完后切换下一集计时器
let loadingHintTimer = null; // 10秒慢加载提示计时器
let recommendationsLoadTimer = null; // 推荐加载兜底定时器（避免首片 HLS 抢带宽）
let recommendationsLoadTriggered = false; // 是否已启动推荐加载
let recommendationsPlayingCleanup = null; // 首次 playing 监听清理器
let pageInitialized = false; // 避免重复初始化页面监听
let episodeDrawer = null; // 播放器内选集面板（全屏可用）
let nextEpisodeCard = null; // 片尾“下一集”倒计时卡片
let temporaryRateActive = false; // 长按倍速期间不记忆倍速
let preferredRateApplied = false; // 每次加载只恢复一次记忆的倍速
let skipMarks = { enabled: true, intro: 0, outro: 0 }; // 当前剧集的片头片尾标记
let playerStats = null; // 「统计信息」面板（网络、缓冲、分片）
let statsTracker = null; // 当前 HLS 实例的下载统计
let videoEnhancer = null; // 画质增强（WebGL FSR 放大 + 锐化）
let danmakuPlugin = null; // 弹幕渲染（artplayer-plugin-danmuku）
let danmakuPanel = null; // 弹幕设置面板（播放器里）
// breaks：认出来的插播广告；timing：上次显示用的时间换算，变了就整体重排
const danmakuState = { key: '', controller: null, result: null, status: '', lastOnMode: 'normal', queued: new Set(), breaks: [], timing: '', generation: 0, lastLazyCheck: 0 };
// ready：新一集的元数据加载完成前，video.currentTime 仍是上一集的进度，不能据此跳过或预加载
let skipState = { introDone: false, outroDone: false, preloaded: false, ready: false };
let nextEpisodePreloadController = null;
let sideEpisodeList = null; // 宽屏时播放器右侧的选集栏
let playbackNotice = null; // 播放中途断流时的提示（重试 / 切换资源）
let playbackRecovery = null; // 当前 HLS 实例的中途错误恢复计划
let playbackRecoveryTimer = null;
let episodeSwitchToken = 0; // 单调递增的切集序号，防止快切竞态
let initialAutoplayAttempted = false; // 首播自动起播是否已尝试
let userPaused = false; // 用户是否主动暂停了当前视频
let programmaticPauseDepth = 0; // 程序性暂停（切集/销毁）不计为用户暂停
let ignoreNextPauseEvent = false; // 兼容 video.pause() 异步派发 pause 事件
const modalHome = { parent: null, nextSibling: null };
const isWebkit = (typeof window.webkitConvertPointFromNodeToPage === 'function')
const LONG_PRESS_EXCLUDED_SELECTOR = [
    'button',
    'input',
    'a',
    window.PlayerEnhancements?.PLAYER_INTERACTIVE_EXCLUDED_SELECTOR || '#modal, .player-fullscreen-modal, .mobile-fullscreen-header, .mobile-fullscreen-footer, .player-interrupted-notice, .player-episode-drawer, .player-next-card, .player-shortcut-help, .player-stats-panel, .danmaku-panel, .player-top-actions, .art-state, .art-controls, .art-setting, .art-settings, .art-info, [data-video-interactive="true"]'
].join(', ');
const PLAYER_SURFACE_INTERACTIVE_SELECTOR = [
    ...(window.PlayerEnhancements?.PLAYER_INTERACTIVE_EXCLUDED_SELECTOR
        ? [window.PlayerEnhancements.PLAYER_INTERACTIVE_EXCLUDED_SELECTOR]
        : ['#modal', '.player-fullscreen-modal', '.mobile-fullscreen-header', '.mobile-fullscreen-footer', '.player-interrupted-notice', '.player-top-actions', '.danmaku-panel', '.art-state', '.art-controls', '.art-setting', '.art-settings', '[data-video-interactive="true"]']),
    '.art-mini-state',
    '.art-control',
    '.art-bottom',
    '.art-progress',
    '.art-setting-item',
    '.art-selector',
    '.art-selector-item',
    '.art-contextmenus',
    '.art-contextmenu',
    '[class*="art-setting"]',
    '[class*="art-selector"]',
    '[class*="art-contextmenu"]',
    '.art-info',
    '.player-stats-panel',
    '.progress-preview',
    'button',
    'a',
    'input',
    'select',
    'textarea',
    'label',
    '[role="button"]'
].join(',');
Artplayer.FULLSCREEN_WEB_IN_BODY = true;
Artplayer.RECONNECT_TIME_MAX = 0;

function setPlayerLoading(visible, message) {
    const nodes = (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function')
        ? Array.from(document.querySelectorAll('#player-loading'))
        : [];
    const fallback = (nodes.length === 0 && typeof document !== 'undefined' && typeof document.getElementById === 'function')
        ? document.getElementById('player-loading')
        : null;
    const targets = nodes.length ? nodes : (fallback ? [fallback] : []);
    const display = visible ? (typeof visible === 'string' ? visible : 'flex') : 'none';
    for (const el of targets) {
        if (!el) continue;
        if (el.style) el.style.display = display;
        if (visible && typeof message === 'string') {
            el.innerHTML = `
                <div class="loading-spinner"></div>
                <div>${escapeHtmlAttr(message)}</div>
            `;
        }
    }
}

// 页面加载
document.addEventListener('DOMContentLoaded', function () {
    // 先检查用户是否已通过密码验证
    if (!isPasswordVerified()) {
        // 隐藏加载提示
        setPlayerLoading(false);
        return;
    }

    initializePageContent();
});

// 监听密码验证成功事件
document.addEventListener('passwordVerified', () => {
    if (pageInitialized) return;
    setPlayerLoading(true);

    initializePageContent();
});

function isM3u8StreamUrl(url) {
    return window.PlayerUrlUtils.isM3u8Url(url);
}

function clearPlaybackTimers() {
    if (saveHistoryTimer) {
        clearTimeout(saveHistoryTimer);
        saveHistoryTimer = null;
    }
    if (playNextTimer) {
        clearTimeout(playNextTimer);
        playNextTimer = null;
    }
    if (loadingHintTimer) {
        clearTimeout(loadingHintTimer);
        loadingHintTimer = null;
    }
    if (progressSaveInterval) {
        clearInterval(progressSaveInterval);
        progressSaveInterval = null;
    }
}

function armLoadingHintTimer() {
    if (loadingHintTimer) {
        clearTimeout(loadingHintTimer);
        loadingHintTimer = null;
    }
    // 10秒后如果仍在加载，但不立即显示错误
    loadingHintTimer = setTimeout(function () {
        loadingHintTimer = null;
        // 如果视频已经播放开始，则不显示错误
        if (art && art.video && art.video.currentTime > 0) {
            return;
        }

        const loadingElement = document.getElementById('player-loading');
        if (loadingElement && loadingElement.style?.display !== 'none') {
            loadingElement.innerHTML = `
                <div class="loading-spinner"></div>
                <div>视频加载时间较长，请耐心等待...</div>
                <div style="font-size: 12px; color: #aaa; margin-top: 10px;">如长时间无响应，请尝试其他视频源</div>
                <div class="error-actions">
                    <button type="button" class="loading-switch-btn error-action-primary" onclick="showResourceSwitchModal()">切换资源</button>
                </div>
            `;
        }
    }, 10000);
}

let hlsNetworkRetryTimer = null; // HLS 启动阶段网络错误指数退避重试计时器

function destroyCurrentHls() {
    if (hlsVideoListenersCleanup) {
        hlsVideoListenersCleanup();
        hlsVideoListenersCleanup = null;
    }
    if (currentHls && typeof currentHls.destroy === 'function') {
        try {
            currentHls.destroy();
        } catch (e) {
        }
    }
    currentHls = null;
    statsTracker = null;
    clearTimeout(hlsNetworkRetryTimer);
    hlsNetworkRetryTimer = null;
    clearTimeout(playbackRecoveryTimer);
    playbackRecoveryTimer = null;
    playbackRecovery = null;
}

function isDirectPlayableVideoUrl(url) {
    return window.SourceUtils.isDirectPlayableUrl(url);
}

function isSameOriginAuthUrl(rawUrl) {
    if (typeof window !== 'undefined' && typeof window.SourceUtils?.isSameOriginAuthUrl === 'function') {
        return window.SourceUtils.isSameOriginAuthUrl(rawUrl);
    }
    // Standalone VM slice fallback for isolated player tests without js/config.js.
    const value = String(rawUrl || '').trim();
    if (!value) return false;
    const origin = (typeof location !== 'undefined' && location?.origin && location.origin !== 'null')
        ? location.origin
        : (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
            ? window.location.origin
            : '');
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

async function resolvePlayableEpisodeFromDetail(videoId, sourceCode, episodeIndex) {
    const apiParams = getDetailApiParamsForSource(sourceCode);
    if (!videoId || !apiParams) return null;

    let data;
    try {
        if (typeof window.fetchVodDetail === 'function') {
            data = await window.fetchVodDetail(sourceCode, videoId, { cacheBust: true, timeoutMs: 8000 });
        } else {
            const requestUrl = `/api/detail?id=${encodeURIComponent(videoId)}${apiParams}&_t=${Date.now()}`;
            const response = await fetch(requestUrl, {
                method: 'GET',
                cache: 'no-cache'
            });
            if (response.status === 401) {
                if (isSameOriginAuthUrl(response.url || requestUrl)) window.handleAuthExpired?.();
                const authError = new Error('登录已过期，请重新验证');
                authError.status = 401;
                throw authError;
            }
            if (!response.ok) return null;
            data = await response.json();
        }
    } catch (error) {
        if (error?.status === 401) throw error;
        return null;
    }
    if (!data?.episodes || data.episodes.length === 0) return null;

    const targetIndex = Number.isInteger(episodeIndex) && episodeIndex >= 0 && episodeIndex < data.episodes.length
        ? episodeIndex
        : 0;
    const targetUrl = data.episodes[targetIndex];
    if (!isDirectPlayableVideoUrl(targetUrl)) return null;

    return {
        url: targetUrl,
        episodes: data.episodes,
        index: targetIndex
    };
}

function isLowResourcePlaybackDevice() {
    const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    const saveData = Boolean(connection && connection.saveData);
    const deviceMemory = Number(navigator.deviceMemory || 0);
    const isMobileDevice = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent || '');

    return saveData || isMobileDevice || (deviceMemory > 0 && deviceMemory <= 4);
}

function buildHlsConfig() {
    const lowResource = isLowResourcePlaybackDevice();
    const defaultLoader = typeof Hls !== 'undefined' && Hls.DefaultConfig ? Hls.DefaultConfig.loader : undefined;
    const loader = adFilteringEnabled && typeof CustomHlsJsLoader !== 'undefined'
        ? CustomHlsJsLoader
        : defaultLoader;

    return {
        debug: false,
        loader,
        enableWorker: true,
        lowLatencyMode: false,
        backBufferLength: lowResource ? 60 : 120,
        maxBufferLength: lowResource ? 30 : 60,
        maxMaxBufferLength: lowResource ? 60 : 120,
        maxBufferSize: lowResource ? 30 * 1000 * 1000 : 64 * 1000 * 1000,
        maxBufferHole: 0.5,
        fragLoadingMaxRetry: 6,
        fragLoadingMaxRetryTimeout: 64000,
        fragLoadingRetryDelay: 1000,
        manifestLoadingMaxRetry: 3,
        manifestLoadingRetryDelay: 1000,
        levelLoadingMaxRetry: 4,
        levelLoadingRetryDelay: 1000,
        startLevel: -1,
        abrEwmaDefaultEstimate: 500000,
        abrBandWidthFactor: 0.95,
        abrBandWidthUpFactor: 0.7,
        abrMaxWithRealBitrate: true,
        stretchShortVideoTrack: true,
        appendErrorMaxRetry: 5,
        liveSyncDurationCount: 3,
        liveDurationInfinity: false
    };
}

function getCurrentPlaybackPosition() {
    if (!art || !art.video) return 0;
    const currentTime = Number(art.video.currentTime || 0);
    return Number.isFinite(currentTime) && currentTime > 0 ? currentTime : 0;
}

function clampPlaybackPosition(position, duration) {
    const numericPosition = Number(position || 0);
    if (!Number.isFinite(numericPosition) || numericPosition <= 10) return 0;

    const numericDuration = Number(duration || 0);
    if (!Number.isFinite(numericDuration) || numericDuration <= 0) {
        return numericPosition;
    }

    return Math.min(numericPosition, Math.max(0, numericDuration - 2));
}

function getStoredPlaybackPosition() {
    try {
        const progressKey = 'videoProgress_' + getVideoId();
        const progressStr = localStorage.getItem(progressKey);
        if (!progressStr) return 0;

        const progress = JSON.parse(progressStr);
        return typeof progress?.position === 'number' ? progress.position : 0;
    } catch (e) {
        return 0;
    }
}

function restorePlaybackPosition() {
    if (!art || !art.video || playbackRestoreApplied) return;

    const urlParams = new URLSearchParams(window.location.search);
    const requestedPosition = Number(urlParams.get('position') || 0);
    const candidatePosition = requestedPosition > 0 ? requestedPosition : getStoredPlaybackPosition();
    const restoredPosition = clampPlaybackPosition(candidatePosition, art.duration || art.video.duration);

    if (restoredPosition > 10) {
        art.currentTime = restoredPosition;
        playbackRestoreApplied = true;
        showPositionRestoreHint(restoredPosition);
        return;
    }

    // 每次加载只尝试恢复一次：时长已知后即使没有可恢复的进度也要标记，
    // 否则之后每次拖动进度触发 canplay 时都会跳回上次保存的进度
    const duration = Number(art.duration || art.video.duration);
    if (Number.isFinite(duration) && duration > 0) playbackRestoreApplied = true;
}

// 浏览器（尤其 iPhone）只允许在用户点过当前页面后播放有声视频，从首页点进播放页不算，所以先静音播放。
// 画面上放一个「点按开启声音」按钮；点页面任何地方（或按任意键）都会恢复声音。
function showAutoplayMutedNotice() {
    if (autoplayMutedNoticeShown) return;
    if (autoplayMutedNoticeCleanup) {
        autoplayMutedNoticeCleanup();
        autoplayMutedNoticeCleanup = null;
    }
    autoplayMutedNoticeShown = true;

    const host = art?.template?.$player;
    let button = null;
    if (host) {
        button = document.createElement('button');
        button.type = 'button';
        button.className = 'autoplay-unmute';
        button.setAttribute('aria-label', '已静音自动播放，点按开启声音');
        button.innerHTML = '<span aria-hidden="true">🔇</span> 点按开启声音';
        host.appendChild(button);
    } else if (art && art.notice) {
        art.notice.show = '已静音自动播放，点击播放器恢复声音';
    }

    // 只用点按（click）和按键：滑动页面结束时的 touchend 不算用户操作，此时取消静音 iPhone 会直接把视频暂停
    const events = ['click', 'keydown'];
    const videoEl = art?.video || null;
    let cleaned = false;
    const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        events.forEach(name => document.removeEventListener(name, restoreSound, true));
        videoEl?.removeEventListener('volumechange', onVolumeChange);
        button?.remove();
        if (autoplayMutedNoticeCleanup === cleanup) {
            autoplayMutedNoticeCleanup = null;
        }
    };
    function restoreSound(event) {
        if (event.type === 'keydown') {
            const key = typeof event.key === 'string' ? event.key : '';
            if (key === 'Escape' || key === 'Tab' || key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta' || event.ctrlKey || event.metaKey || event.altKey) {
                return;
            }
            if (typeof isTypingTarget === 'function' && isTypingTarget(event.target)) {
                return;
            }
            if (typeof hasVisiblePlayerModal === 'function' && hasVisiblePlayerModal({ includeDanmaku: true })) {
                return;
            }
            if (art && art.video) {
                art.muted = false;
                art.video.muted = false;
            }
            // 按 M 解除静音时拦截冒泡，避免 handleKeyboardShortcuts 再次翻回静音
            if (key.toLowerCase() === 'm') {
                event.preventDefault();
                event.stopPropagation?.();
                event.stopImmediatePropagation?.();
                if (typeof showShortcutHint === 'function') {
                    showShortcutHint('已取消静音', 'down');
                }
            }
            cleanup();
            return;
        }

        const target = event.target;
        const unmuteBtn = target?.closest?.('.autoplay-unmute');
        if (!unmuteBtn) {
            if (target?.closest?.('.lt-player-topbar, .player-header-fixed, .player-header, #homeButton, #goBack, .lt-player-search, .lt-player-search-toggle, #playerSearchInput, #modal, #passwordModal, .cast-panel-backdrop, .danmaku-panel, footer')) {
                return;
            }
            if (typeof hasVisiblePlayerModal === 'function' && hasVisiblePlayerModal({ includeDanmaku: true })) {
                return;
            }
            const playerHost = host || document.getElementById('player');
            if (!playerHost || !playerHost.contains(target)) {
                return;
            }
        }
        if (art && art.video) {
            art.muted = false;
            art.video.muted = false;
        }
        // 点的是这个按钮：只开声音，不要再触发画面上的暂停 / 显示控制栏
        if (button && unmuteBtn) {
            event.preventDefault();
            event.stopPropagation?.();
            event.stopImmediatePropagation?.();
        }
        cleanup();
    }
    function onVolumeChange() {
        if (videoEl && !videoEl.muted) cleanup();
    }
    events.forEach(name => document.addEventListener(name, restoreSound, true));
    videoEl?.addEventListener('volumechange', onVolumeChange);
    autoplayMutedNoticeCleanup = cleanup;
}

function tryStartPlayback() {
    if (!art || !art.video) return Promise.resolve(false);

    const playbackPromise = art.video.play();
    if (!playbackPromise || typeof playbackPromise.catch !== 'function') {
        return Promise.resolve(true);
    }

    return playbackPromise.catch(error => {
        // 快速切集会让上一次 play() 以 AbortError 结束，这不是自动播放限制，不能静音
        if (!window.PlayerEnhancements?.shouldMuteAfterPlayRejection(error)) return false;
        art.muted = true;
        art.video.muted = true;

        const mutedPlaybackPromise = art.video.play();
        if (!mutedPlaybackPromise || typeof mutedPlaybackPromise.catch !== 'function') {
            showAutoplayMutedNotice();
            return true;
        }

        return mutedPlaybackPromise
            .then(() => {
                showAutoplayMutedNotice();
                return true;
            })
            .catch(() => {
                if (art && art.video) {
                    art.muted = false;
                    art.video.muted = false;
                }
                return false;
            });
    })
        .then(result => result !== false);
}

function isMobilePlaybackDevice() {
    // 电视版：遥控器操作，按电脑版的界面和逻辑来（没有触屏手势层，弹幕用大字号）
    if (window.TVMode?.active) return false;
    return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isPlayerFullscreenActive() {
    const playerEl = document.getElementById('player');
    const fullscreenElement = document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.mozFullScreenElement ||
        document.msFullscreenElement;

    return Boolean(
        art?.fullscreen ||
        art?.fullscreenWeb ||
        (playerEl && fullscreenElement && (fullscreenElement === playerEl || fullscreenElement.contains(playerEl) || playerEl.contains(fullscreenElement)))
    );
}

function getPlayerFullscreenHost() {
    const playerEl = document.getElementById('player');
    const fullscreenElement = document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.mozFullScreenElement ||
        document.msFullscreenElement;

    if (playerEl && fullscreenElement && (fullscreenElement === playerEl || fullscreenElement.contains(playerEl) || playerEl.contains(fullscreenElement))) {
        return fullscreenElement;
    }

    if (art?.fullscreen || art?.fullscreenWeb) {
        return art?.template?.$player || playerEl?.closest('.art-video-player') || playerEl;
    }

    return null;
}

function isMobilePortraitViewport() {
    return window.matchMedia('(max-width: 640px) and (orientation: portrait)').matches;
}

function updatePlayerControlDensity() {
    const playerEl = document.getElementById('player');
    if (!playerEl) return;

    const fullscreenActive = isPlayerFullscreenActive();
    playerEl.classList.toggle('player-fullscreen-controls', fullscreenActive);
    playerEl.classList.toggle('mobile-portrait-compact-controls', isMobilePortraitViewport() && !fullscreenActive);
    mobileFullscreenInteraction?.sync();
}

function setupPlayerControlDensity() {
    if (playerControlDensityCleanup) {
        playerControlDensityCleanup();
        playerControlDensityCleanup = null;
    }

    const update = () => updatePlayerControlDensity();
    window.addEventListener('resize', update);
    window.addEventListener('orientationchange', update);
    document.addEventListener('fullscreenchange', update);
    document.addEventListener('webkitfullscreenchange', update);
    update();

    playerControlDensityCleanup = () => {
        window.removeEventListener('resize', update);
        window.removeEventListener('orientationchange', update);
        document.removeEventListener('fullscreenchange', update);
        document.removeEventListener('webkitfullscreenchange', update);
    };
}

function maybeLockLandscapeOrientation() {
    if (!isMobilePlaybackDevice() || (!isPlayerFullscreenActive() && !art?.video?.webkitDisplayingFullscreen)) return Promise.resolve(false);
    if (!screen.orientation || typeof screen.orientation.lock !== 'function') return Promise.resolve(false);

    return screen.orientation.lock('landscape')
        .then(() => {
            if (!isPlayerFullscreenActive() && !art?.video?.webkitDisplayingFullscreen) { unlockLandscapeOrientation(); return false; }
            return true;
        })
        .catch(() => false);
}

function unlockLandscapeOrientation() {
    if (!screen.orientation || typeof screen.orientation.unlock !== 'function') return;
    try {
        screen.orientation.unlock();
    } catch (e) {
    }
}

// iPhone 的 Safari 不能把网页元素全屏，只能「网页全屏」（地址栏和工具栏还在）；视频本身可以进入
// 系统全屏，这才是真正的全屏，但系统播放器里看不到弹幕和手势层。
// 所以：开着弹幕时全屏按钮用网页全屏（竖着拿手机时把播放器横过来），关了弹幕用系统全屏；设置里两种都能手动选。
function usesNativeVideoFullscreen() {
    return !document.fullscreenEnabled && !document.webkitFullscreenEnabled &&
        typeof art?.video?.webkitEnterFullscreen === 'function';
}

function prefersWebFullscreen() {
    return Boolean(danmakuPlugin) && readDanmakuMode() !== 'off' && danmakuState.status !== DANMAKU_NOT_FOUND;
}

function enterNativeVideoFullscreen({ force = false } = {}) {
    if (!usesNativeVideoFullscreen() || (!force && prefersWebFullscreen())) return false;
    try {
        if (art.fullscreenWeb) art.fullscreenWeb = false;
        art.video.webkitEnterFullscreen();
        return true;
    } catch (error) {
        return false;
    }
}

// 进入系统全屏时，画质增强的画布不在系统播放器里，先关掉（视频本身是隐藏在画布下面的），退出后恢复
function setupNativeFullscreenHandoff(video) {
    let enhanceMode = 'off';
    video.addEventListener('webkitbeginfullscreen', () => {
        enhanceMode = videoEnhancer?.mode || 'off';
        if (enhanceMode !== 'off') videoEnhancer.setMode('off', { remember: false });
    });
    video.addEventListener('webkitendfullscreen', () => {
        if (enhanceMode !== 'off' && videoEnhancer) videoEnhancer.setMode(enhanceMode, { remember: false });
        enhanceMode = 'off';
    });
}

function setupWebFullscreenSetting() {
    if (!usesNativeVideoFullscreen() || typeof art?.setting?.update !== 'function') return;
    try {
        art.setting.update({
            name: 'web-fullscreen',
            html: '网页全屏',
            tooltip: '有弹幕和手势',
            onClick() {
                art.setting.show = false;
                art.fullscreenWeb = !art.fullscreenWeb;
                updatePlayerControlDensity();
                return '有弹幕和手势';
            }
        });
        art.setting.update({
            name: 'system-fullscreen',
            html: '系统全屏',
            tooltip: '看不到弹幕',
            onClick() {
                art.setting.show = false;
                enterNativeVideoFullscreen({ force: true });
                return '看不到弹幕';
            }
        });
    } catch (error) { console.warn('更新播放设置失败:', error); }
}

// iPhone 网页全屏：手机竖着拿、视频是横的，就把播放器转 90° 铺满屏幕，像系统全屏一样横着看。
// 转过来以后播放器自带的进度条拖动会按 art.isRotate 换方向；手机转成横屏时不用再转，恢复原样。
function setupWebFullscreenRotation() {
    if (!usesNativeVideoFullscreen() || !art?.template?.$player) return;
    const player = art.template.$player;
    const ROTATED = 'lt-rotated';
    const apply = () => {
        if (!art || art.template?.$player !== player) return;
        const width = window.innerWidth;
        const height = window.innerHeight;
        const video = art.video;
        const landscapeVideo = !(video?.videoWidth && video?.videoHeight) || video.videoWidth >= video.videoHeight;
        const rotate = art.fullscreenWeb && landscapeVideo && width < height;
        const wasRotated = player.classList.contains(ROTATED);
        // 页面样式用 !important 把播放器锁成 100% 宽高，这里也要用 important 才盖得过
        const STYLE = {
            width: `${height}px`, height: `${width}px`, 'max-height': 'none',
            'transform-origin': '0 0', transform: `rotate(90deg) translate(0, -${width}px)`
        };
        if (rotate) {
            for (const [name, value] of Object.entries(STYLE)) player.style.setProperty(name, value, 'important');
            player.classList.add(ROTATED);
            art.isRotate = true;
        } else if (wasRotated) {
            for (const name of Object.keys(STYLE)) player.style.removeProperty(name);
            player.classList.remove(ROTATED);
            art.isRotate = false;
        } else {
            return;
        }
        art.emit('resize');
    };
    let timer = null;
    let fullscreenTimer = null;
    const later = () => { clearTimeout(timer); timer = setTimeout(apply, 120); };
    art.on('fullscreenWeb', () => { clearTimeout(fullscreenTimer); fullscreenTimer = setTimeout(apply, 0); });
    art.on('video:loadedmetadata', later);
    window.addEventListener('resize', later);
    window.addEventListener('orientationchange', later);
    art.on('destroy', () => {
        clearTimeout(timer);
        clearTimeout(fullscreenTimer);
        timer = null;
        fullscreenTimer = null;
        window.removeEventListener('resize', later);
        window.removeEventListener('orientationchange', later);
    });
}

function toggleFullscreenMode() {
    if (!art) return;
    if (!art.fullscreenWeb && enterNativeVideoFullscreen()) return;
    if (!document.fullscreenEnabled && isMobilePlaybackDevice()) {
        art.fullscreenWeb = !art.fullscreenWeb;
        return;
    }
    if (!document.fullscreenEnabled && typeof art.video?.webkitEnterFullscreen === 'function') {
        try { art.video.webkitEnterFullscreen(); } catch {}
        return;
    }
    art.fullscreen = !art.fullscreen;
    showShortcutHint('切换全屏', 'fullscreen');
}

function shouldIgnorePlayerSurfaceToggle(event) {
    const target = event?.target;
    const playerEl = art?.template?.$player || document.getElementById('player');
    if (!target || !playerEl || !playerEl.contains(target)) return true;
    if (target.closest(PLAYER_SURFACE_INTERACTIVE_SELECTOR)) return true;
    return false;
}

function togglePlaybackFromSurface() {
    if (!art || !art.video) return;
    art.toggle();
    showShortcutHint(art.video.paused ? '已暂停' : '继续播放', 'play');
}

function setupPlayerSurfaceToggle() {
    const playerEl = art?.template?.$player || document.getElementById('player');
    if (!playerEl) return;

    if (playerSurfaceCleanup) {
        playerSurfaceCleanup();
        playerSurfaceCleanup = null;
    }

    let clickTimer = null;
    let lastPointerType = '';
    let controlsHideTimer = null;
    const clearClickTimer = () => {
        if (clickTimer) {
            clearTimeout(clickTimer);
            clickTimer = null;
        }
    };
    const isTouchTap = event => (event.pointerType || lastPointerType) === 'touch' ||
        (!event.pointerType && !lastPointerType && isMobilePlaybackDevice());
    const rememberPointerType = event => { lastPointerType = event.pointerType || ''; };

    // 触屏：单击显示/隐藏控制栏，双击播放/暂停（与主流视频网站一致）
    const toggleControlsFromTap = () => {
        if (!art?.controls) return;
        const show = !art.controls.show;
        art.controls.show = show;
        clearTimeout(controlsHideTimer);
        if (show && !art.video.paused) {
            controlsHideTimer = setTimeout(() => { if (art && !art.video.paused) art.controls.show = false; }, 3500);
        }
    };

    const consumeSurfaceEvent = (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (typeof event.stopImmediatePropagation === 'function') {
            event.stopImmediatePropagation();
        }
    };

    // 双击：左侧三分之一快退 10 秒，右侧三分之一快进 10 秒，中间播放/暂停
    const handleDoubleTap = (event) => {
        const point = window.PlayerEnhancements.playerPoint(event.clientX, event.clientY, playerEl.getBoundingClientRect(), art?.isRotate);
        const zone = window.PlayerEnhancements.doubleTapZone(point.x, { left: 0, width: point.width });
        if (zone === 'center') {
            togglePlaybackFromSurface();
            return;
        }
        const delta = zone === 'back' ? -10 : 10;
        art.currentTime = window.PlayerEnhancements.clampSeek(art.currentTime, delta, art.duration);
        showShortcutHint(`${delta < 0 ? '快退' : '快进'} 10 秒`, delta < 0 ? 'left' : 'right');
    };

    const handleTouchTap = (event, singleTapAction) => {
        if (clickTimer) {
            clearClickTimer();
            handleDoubleTap(event);
            return;
        }
        clickTimer = setTimeout(() => {
            clickTimer = null;
            singleTapAction();
        }, 260);
    };

    const handleSurfaceClick = (event) => {
        if (shouldIgnorePlayerSurfaceToggle(event)) return;
        if (mobileFullscreenInteraction?.active) {
            consumeSurfaceEvent(event);
            if (mobileFullscreenInteraction.shouldSuppressClick()) return;
            // A tap on the picture closes the settings opened from 更多.
            if (art.setting?.show) { art.setting.show = false; return; }
            handleTouchTap(event, () => mobileFullscreenInteraction?.toggleChrome());
            return;
        }
        if (isTouchTap(event)) {
            consumeSurfaceEvent(event);
            handleTouchTap(event, toggleControlsFromTap);
            return;
        }
        // 双击的第二下也要拦住，否则播放器自己的单击处理会把视频暂停
        consumeSurfaceEvent(event);
        if (event.detail > 1) return;

        clearClickTimer();
        clickTimer = setTimeout(() => {
            clickTimer = null;
            togglePlaybackFromSurface();
        }, 180);
    };

    const handleSurfaceDoubleClick = (event) => {
        if (shouldIgnorePlayerSurfaceToggle(event)) return;
        if (mobileFullscreenInteraction?.active || isTouchTap(event)) {
            // 触屏双击已在单击处理中识别为播放/暂停
            consumeSurfaceEvent(event);
            return;
        }

        consumeSurfaceEvent(event);
        clearClickTimer();
        toggleFullscreenMode();
    };

    playerEl.addEventListener('pointerdown', rememberPointerType, true);
    playerEl.addEventListener('click', handleSurfaceClick, true);
    playerEl.addEventListener('dblclick', handleSurfaceDoubleClick, true);

    playerSurfaceCleanup = () => {
        clearClickTimer();
        clearTimeout(controlsHideTimer);
        playerEl.removeEventListener('pointerdown', rememberPointerType, true);
        playerEl.removeEventListener('click', handleSurfaceClick, true);
        playerEl.removeEventListener('dblclick', handleSurfaceDoubleClick, true);
    };
}

function getNativeCastVideoUrl(video = art?.video) {
    const sourceElement = video?.querySelector?.('source');
    return currentVideoUrl || video?.currentSrc || video?.src || sourceElement?.src || '';
}

function resolveNativeCastMime(url) {
    if (!url) return '';
    if (isM3u8StreamUrl(url)) return 'application/x-mpegURL';
    const proxied = typeof window !== 'undefined' ? window.PlayerUrlUtils?.parseProxyUrl?.(url) : null;
    const candidate = proxied?.targetUrl || String(url).trim();
    let pathname = candidate;
    try {
        pathname = new URL(candidate, window.location?.href || 'http://libretv.local').pathname;
    } catch {
        pathname = candidate.split(/[?#]/)[0];
    }
    const ext = (pathname.match(/\.([a-z0-9]{2,5})$/i)?.[1] || '').toLowerCase();
    if (ext === 'mp4' || ext === 'm4v') return 'video/mp4';
    if (ext === 'webm') return 'video/webm';
    if (ext === 'mov') return 'video/quicktime';
    if (ext === 'mkv') return 'video/x-matroska';
    if (ext === 'ogv') return 'video/ogg';
    return '';
}

function prepareVideoForNativeCast(video = art?.video, url = getNativeCastVideoUrl(video)) {
    if (!video) return '';

    try {
        video.setAttribute('x-webkit-airplay', 'allow');
        video.setAttribute('webkit-playsinline', 'true');
        video.setAttribute('playsinline', 'true');

        if (url) {
            // On Safari 17+ hls.js plays through a <source src="blob:…"> it adds itself (Managed
            // Media Source). That one must stay first and untouched, or Safari loads the playlist
            // natively and the ad filter, quality menu and stats stop working. AirPlay gets its own
            // <source> after it with the matching MIME type, which also lets remote playback stay enabled.
            let sourceElement = video.querySelector('source[data-native-cast]');
            if (!sourceElement) {
                sourceElement = document.createElement('source');
                sourceElement.dataset.nativeCast = 'true';
                video.appendChild(sourceElement);
            }
            const mime = resolveNativeCastMime(url);
            if (mime) {
                sourceElement.type = mime;
            } else {
                sourceElement.removeAttribute?.('type');
            }
            sourceElement.src = url;
        }
        video.disableRemotePlayback = false;
        video.removeAttribute('disableRemotePlayback');
    } catch (e) {
    }

    return url || '';
}

function buildPresentationCastUrl(video = art?.video, { prepare = true } = {}) {
    const url = prepare ? prepareVideoForNativeCast(video) : getNativeCastVideoUrl(video);
    if (!url) return '';

    const castUrl = new URL('cast.html', window.location.href);
    castUrl.searchParams.set('url', url);
    castUrl.searchParams.set('title', currentVideoTitle || document.title || 'LibreTV');

    const position = Math.floor(Number(video?.currentTime || 0));
    if (position > 1) {
        castUrl.searchParams.set('position', String(position));
    }

    return castUrl.href;
}

async function startPresentationCast(video = art?.video) {
    if (typeof PresentationRequest !== 'function') return false;

    const castUrl = buildPresentationCastUrl(video);
    if (!castUrl) return false;

    const request = new PresentationRequest([castUrl]);
    const connection = await request.start();
    if (connection && typeof connection.addEventListener === 'function') {
        connection.addEventListener('connect', () => showToast('投屏已连接', 'success'), { once: true });
    }
    showToast('投屏已启动', 'success');
    return true;
}

function normalizeCastAvailability(availability) {
    if (availability && typeof availability === 'object' && 'value' in availability) {
        return Boolean(availability.value);
    }

    return Boolean(availability);
}

async function detectPresentationCastAvailability(video = art?.video) {
    const castUrl = buildPresentationCastUrl(video, { prepare: false });
    if (!castUrl || typeof PresentationRequest !== 'function') return false;

    try {
        if (typeof PresentationRequest.getAvailability === 'function') {
            const availability = await PresentationRequest.getAvailability([castUrl]);
            if (normalizeCastAvailability(availability)) return true;
        }
    } catch (e) {
    }

    try {
        const request = new PresentationRequest([castUrl]);
        if (typeof request.getAvailability !== 'function') return false;

        const availability = await request.getAvailability();
        return normalizeCastAvailability(availability);
    } catch (e) {
        return false;
    }
}

function detectRemotePlaybackAvailability(video = art?.video, callbacks = {}) {
    if (!video?.remote || typeof video.remote.watchAvailability !== 'function') {
        return Promise.resolve(false);
    }

    return new Promise((resolve) => {
        let settled = false;
        const settle = (available) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            resolve(Boolean(available));
        };
        const timeout = setTimeout(() => settle(false), 1200);

        try {
            const watchPromise = video.remote.watchAvailability((available) => {
                const normalized = Boolean(available);
                if (typeof callbacks.onAvailabilityChange === 'function') {
                    callbacks.onAvailabilityChange(normalized);
                }
                settle(normalized);
            });

            if (watchPromise && typeof watchPromise.then === 'function') {
                watchPromise
                    .then((watchId) => {
                        if (typeof callbacks.onRemoteWatchId === 'function') {
                            callbacks.onRemoteWatchId(watchId);
                        }
                    })
                    .catch(() => settle(false));
            }
        } catch (e) {
            settle(false);
        }
    });
}

async function detectCastAvailability(video = art?.video, callbacks = {}) {
    if (!video) return false;
    if (typeof video.webkitShowPlaybackTargetPicker === 'function') return true;
    if (await detectPresentationCastAvailability(video)) return true;

    return detectRemotePlaybackAvailability(video, callbacks);
}

function cleanupCastAvailability() {
    if (castAvailabilityCleanup) {
        castAvailabilityCleanup();
        castAvailabilityCleanup = null;
    }
    castAvailabilityVideo = null;
}

function setCastButtonAvailable(available) {
    if (playerTopActionsEl) {
        playerTopActionsEl.hidden = !available;
    }
}

function setupCastAvailability() {
    cleanupCastAvailability();
    setCastButtonAvailable(false);

    const video = art?.video;
    if (!video || !playerTopActionsEl) return;

    castAvailabilityVideo = video;
    let disposed = false;
    let remoteWatchId = null;
    const cancelRemoteWatch = (watchId) => {
        if (watchId === null || watchId === undefined || typeof video.remote?.cancelWatchAvailability !== 'function') return;
        try {
            const cancelResult = video.remote.cancelWatchAvailability(watchId);
            if (cancelResult && typeof cancelResult.catch === 'function') {
                cancelResult.catch(() => {});
            }
        } catch (e) {
        }
    };
    const applyAvailability = (available) => {
        if (disposed) return;
        setCastButtonAvailable(available);
    };

    castAvailabilityCleanup = () => {
        disposed = true;
        const watchId = remoteWatchId;
        remoteWatchId = null;
        cancelRemoteWatch(watchId);
    };

    detectCastAvailability(video, {
        onAvailabilityChange: applyAvailability,
        onRemoteWatchId(watchId) {
            if (disposed) {
                cancelRemoteWatch(watchId);
                return;
            }
            remoteWatchId = watchId;
        }
    })
        .then(applyAvailability)
        .catch(() => applyAvailability(false));
}

function isCastCancelError(error) {
    return ['AbortError', 'NotFoundError', 'NotAllowedError'].includes(error?.name);
}

function showNativeCastError(error) {
    if (error?.name === 'NotFoundError') {
        showToast('未发现可用投屏设备，请确认电视和本机在同一网络', 'warning');
        return;
    }

    if (error?.name === 'NotAllowedError') {
        showToast('请直接点击投屏按钮启动，浏览器拦截了本次请求', 'warning');
        return;
    }

    if (error?.name === 'AbortError') return;

    showToast('当前浏览器无法直接投屏，请尝试浏览器菜单投屏或 Safari AirPlay', 'warning');
}

async function requestNativeCast(event) {
    event?.preventDefault();
    event?.stopPropagation();
    if (typeof event?.stopImmediatePropagation === 'function') {
        event.stopImmediatePropagation();
    }

    const video = art?.video;
    if (!video) {
        showToast('播放器尚未准备好，请稍后重试', 'warning');
        return;
    }

    prepareVideoForNativeCast(video);

    if (typeof video.webkitShowPlaybackTargetPicker === 'function') {
        try {
            video.webkitShowPlaybackTargetPicker();
            return;
        } catch (error) {
            if (!isCastCancelError(error)) {
                showNativeCastError(error);
            }
        }
    }

    try {
        if (await startPresentationCast(video)) return;
    } catch (error) {
        if (!isCastCancelError(error)) {
            showNativeCastError(error);
            return;
        }
    }

    try {
        if (video.remote && typeof video.remote.prompt === 'function') {
            await video.remote.prompt();
            return;
        }

        showToast('当前浏览器不支持网页内投屏，请使用浏览器菜单投屏或 Safari AirPlay', 'warning');
    } catch (error) {
        showNativeCastError(error);
    }
}

function setupPlayerTopActions() {
    const playerEl = document.getElementById('player');
    if (!playerEl) return;

    playerTopActionsEl = playerEl.querySelector('.player-top-actions');
    if (!playerTopActionsEl) {
        playerTopActionsEl = document.createElement('div');
        playerTopActionsEl.className = 'player-top-actions';
        playerTopActionsEl.dataset.videoInteractive = 'true';
        playerEl.appendChild(playerTopActionsEl);
    }

    if (!playerTopActionsEl.querySelector('.player-top-action-btn')) {
        playerTopActionsEl.innerHTML = `
            <button type="button" class="player-top-action-btn" data-video-interactive="true" aria-label="投屏" title="投屏">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7A2.5 2.5 0 0 1 17.5 16H16a1 1 0 1 1 0-2h1.5a.5.5 0 0 0 .5-.5v-7a.5.5 0 0 0-.5-.5h-11a.5.5 0 0 0-.5.5V8a1 1 0 0 1-2 0V6.5Z" fill="currentColor"/>
                    <path d="M4 18.5a1.5 1.5 0 0 1 1.5 1.5H4v-1.5Zm0-4A5.5 5.5 0 0 1 9.5 20h-2A3.5 3.5 0 0 0 4 16.5v-2Zm0-4A9.5 9.5 0 0 1 13.5 20h-2A7.5 7.5 0 0 0 4 12.5v-2Z" fill="currentColor"/>
                </svg>
            </button>
        `;

        const castButton = playerTopActionsEl.querySelector('button');
        castButton?.addEventListener('click', requestNativeCast);
    }

    const activeVideo = art?.video || null;
    if (activeVideo !== castAvailabilityVideo) {
        setupCastAvailability();
    }
}

function playerControlIcon(name) {
    const icons = {
        prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 6a1 1 0 0 1 2 0v4.1l7.4-4.8A1 1 0 0 1 18 6.1v11.8a1 1 0 0 1-1.6.8L9 13.9V18a1 1 0 1 1-2 0V6Z" fill="currentColor"/></svg>',
        next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 6a1 1 0 1 0-2 0v4.1L7.6 5.3A1 1 0 0 0 6 6.1v11.8a1 1 0 0 0 1.6.8l7.4-4.8V18a1 1 0 1 0 2 0V6Z" fill="currentColor"/></svg>',
        resource: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7h10l-2.2-2.2a1 1 0 1 1 1.4-1.4l4 4a1 1 0 0 1 0 1.4l-4 4a1 1 0 1 1-1.4-1.4L17 9H7a1 1 0 0 1 0-2Zm10 10H7l2.2 2.2a1 1 0 0 1-1.4 1.4l-4-4a1 1 0 0 1 0-1.4l4-4a1 1 0 1 1 1.4 1.4L7 15h10a1 1 0 1 1 0 2Z" fill="currentColor"/></svg>',
        quality: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Zm0 2v10h14V7H5Zm2 3h2v4H7v-4Zm4-1h2v5h-2V9Zm4-1h2v6h-2V8Z" fill="currentColor"/></svg>',
        fullscreen: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9V5h4a1 1 0 0 0 0-2H4a1 1 0 0 0-1 1v5a1 1 0 0 0 2 0Zm10-6a1 1 0 1 0 0 2h4v4a1 1 0 1 0 2 0V4a1 1 0 0 0-1-1h-5ZM5 15a1 1 0 1 0-2 0v5a1 1 0 0 0 1 1h5a1 1 0 1 0 0-2H5v-4Zm16 0a1 1 0 1 0-2 0v4h-4a1 1 0 1 0 0 2h5a1 1 0 0 0 1-1v-5Z" fill="currentColor"/></svg>'
    };
    return icons[name] || '';
}

function formatQualityBitrate(bitrate) {
    if (!(bitrate > 0)) return '';
    if (bitrate >= 1_000_000) return `${(bitrate / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
    return `${Math.round(bitrate / 1000)}K`;
}

function buildHlsQualityOptions() {
    const levels = Array.isArray(currentHls?.levels) ? currentHls.levels : [];
    const currentLevel = typeof currentHls?.currentLevel === 'number' ? currentHls.currentLevel : -1;
    const heightBitrates = new Map();
    levels.forEach(level => {
        const height = Number(level?.height || 0);
        const bitrate = Number(level?.bitrate || 0);
        if (height > 0) {
            if (!heightBitrates.has(height)) heightBitrates.set(height, new Set());
            heightBitrates.get(height).add(bitrate);
        }
    });
    const seen = new Set();
    const options = [{
        html: '自动',
        level: -1,
        default: currentLevel === -1
    }];

    levels.forEach((level, index) => {
        const height = Number(level?.height || 0);
        const bitrate = Number(level?.bitrate || 0);
        const hasMultipleBitrates = height > 0 && (heightBitrates.get(height)?.size || 0) > 1;
        const label = height > 0
            ? (hasMultipleBitrates
                ? (bitrate > 0 ? `${height}p · ${formatQualityBitrate(bitrate)}` : `${height}p · 线路 ${index + 1}`)
                : `${height}p`)
            : bitrate > 0
                ? `${Math.round(bitrate / 1000)}kbps`
                : `线路 ${index + 1}`;
        const key = height > 0
            ? `${height}-${bitrate}`
            : bitrate > 0
                ? `b-${bitrate}`
                : `i-${index}`;
        if (seen.has(key)) return;
        seen.add(key);
        options.push({
            html: label,
            level: index,
            default: currentLevel === index
        });
    });

    if (!options.some(item => item.default)) {
        options[0].default = true;
    }

    return options;
}

function applyHlsQuality(item) {
    if (!currentHls || typeof item?.level !== 'number') return '自动';

    const resumePosition = getCurrentPlaybackPosition();
    currentHls.currentLevel = item.level;
    currentHls.nextLevel = item.level;

    if (resumePosition > 0 && art?.video) {
        try {
            art.video.currentTime = resumePosition;
        } catch (e) {
        }
    }

    const label = item.html || '自动';
    showShortcutHint(`清晰度 ${label}`, 'up');
    return label;
}

function updateHlsQualityControl() {
    if (!art || !art.controls || typeof art.controls.update !== 'function') return;

    const selector = buildHlsQualityOptions();
    const active = selector.find(item => item.default) || selector[0];
    art.controls.update({
        name: 'quality',
        index: 12,
        position: 'right',
        html: playerControlIcon('quality'),
        tooltip: `清晰度：${active.html}`,
        selector,
        onSelect(item) {
            return applyHlsQuality(item);
        }
    });
}

function buildRateOptions(activeRate = art?.playbackRate || window.PlayerEnhancements.readStoredRate()) {
    return window.PlayerEnhancements.PLAYBACK_RATES.map(rate => ({
        html: rate === 1 ? '正常' : `${rate}x`,
        rate,
        default: Number(activeRate) === rate
    }));
}

function buildPlaybackRateControl(activeRate = art?.playbackRate || window.PlayerEnhancements.readStoredRate(), { showHint = false } = {}) {
    return {
        name: 'playback-rate',
        index: 10,
        position: 'right',
        html: window.PlayerEnhancements.rateLabel(activeRate),
        tooltip: '播放速度',
        selector: buildRateOptions(activeRate),
        onSelect(item) {
            art.playbackRate = item.rate;
            window.PlayerEnhancements.storeRate(item.rate);
            if (showHint) showShortcutHint(`${item.rate === 1 ? '正常' : item.rate + ' 倍'}速度`, 'right');
            return window.PlayerEnhancements.rateLabel(item.rate);
        }
    };
}

function updateRateControl() {
    if (!art || !art.controls || typeof art.controls.update !== 'function') return;
    art.controls.update(buildPlaybackRateControl(art.playbackRate || 1, { showHint: true }));
}

// 每次加载视频只恢复一次全局记忆的倍速
function applyPreferredPlaybackRate() {
    if (!art || preferredRateApplied) return;
    preferredRateApplied = true;
    const rate = window.PlayerEnhancements.readStoredRate();
    if (art.playbackRate !== rate) art.playbackRate = rate;
}

function updateEpisodeControlVisibility() {
    const playerEl = art?.template?.$player;
    if (!playerEl) return;
    playerEl.classList.toggle('player-single-episode', !(currentEpisodes.length > 1));
}

function getNextEpisodeInfo() {
    const nextIndex = currentEpisodeIndex + 1;
    if (nextIndex >= currentEpisodes.length) return null;
    return window.PlayerEnhancements.episodeLabel(nextIndex, currentEpisodeNames[nextIndex]);
}

// 选集面板和下一集卡片挂在播放器内部，全屏时同样可用
function setupPlayerOverlays() {
    const statsWereOpen = Boolean(playerStats?.isOpen);
    episodeDrawer?.destroy();
    nextEpisodeCard?.destroy();
    shortcutHelp?.destroy();
    playbackNotice?.destroy();
    playerStats?.destroy();
    playerStats = null;
    videoEnhancer?.destroy();
    videoEnhancer = null;
    episodeDrawer = null;
    nextEpisodeCard = null;
    shortcutHelp = null;
    playbackNotice = null;
    const host = art?.template?.$player;
    if (!host || !window.PlayerEnhancements) return;

    episodeDrawer = window.PlayerEnhancements.createEpisodeDrawer({
        host,
        getEpisodes: () => currentEpisodes,
        getNames: () => currentEpisodeNames,
        getIndex: () => currentEpisodeIndex,
        isReversed: () => episodesReversed,
        onSelect: index => { if (index !== currentEpisodeIndex) playEpisode(index); }
    });
    nextEpisodeCard = window.PlayerEnhancements.createNextEpisodeCard({
        host,
        video: art.video,
        getNext: getNextEpisodeInfo,
        isEnabled: () => autoplayEnabled && skipState.ready,
        onPlayNext: playNextEpisode,
        getEndTime: getEffectiveEndTime
    });
    shortcutHelp = window.PlayerEnhancements.createShortcutHelp(host);
    playbackNotice = window.PlayerEnhancements.createPlaybackNotice(host, {
        onRetry: retryInterruptedPlayback,
        onSwitch: showSwitchResourceModal
    });
    skipMarks = window.PlayerEnhancements.readSkipMarks(currentVideoTitle);
    updateSkipSettings();
    setupVideoEnhance(host);
    setupDanmaku();
    setupPlayerStats(host, statsWereOpen);
    if (!isMobilePlaybackDevice() && typeof art.setting?.update === 'function') {
        art.setting.update({
            name: 'shortcut-help',
            html: '键盘快捷键',
            tooltip: '按 ? 键',
            onClick() {
                shortcutHelp?.toggle();
                return '按 ? 键';
            }
        });
    }
    host.classList.toggle('player-touch-device', isMobilePlaybackDevice());

    // 快捷键提示放进播放器，居中显示在画面上（全屏时也可见）
    const hint = document.getElementById('shortcutHint');
    if (hint && hint.parentElement !== host) host.appendChild(hint);
    updateEpisodeControlVisibility();
}

// 画质增强：设置里选「标准 / 锐利」后由 GPU 实时放大锐化，选择会记住；浏览器不支持 WebGL2 时不显示
function setupVideoEnhance(host) {
    if (!window.VideoEnhance?.isSupported() || !art?.video || typeof art.setting?.update !== 'function') return;
    const { MODES } = window.VideoEnhance;
    videoEnhancer = window.VideoEnhance.create({ host, video: art.video, art, setting: art.setting, notify: message => showToast(message, 'info') });
    const saved = window.VideoEnhance.readMode();
    const mode = saved === 'off' ? 'off' : videoEnhancer.setMode(saved, { remember: false });
    try {
        art.setting.update({
            name: 'video-enhance',
            html: '画质增强',
            tooltip: MODES[mode].label,
            selector: Object.entries(MODES).map(([value, item]) => ({ html: item.label, value, default: value === mode })),
            onSelect(item) {
                const applied = videoEnhancer?.setMode(item.value) || 'off';
                showShortcutHint(applied === 'off' ? '画质增强：关闭' : `画质增强：${MODES[applied].label}`, 'right');
                return MODES[applied].label;
            }
        });
    } catch (error) { console.warn('更新播放设置失败:', error); }
}

// ---- 弹幕：设置里的「弹幕」打开弹幕设置面板（密度、行数、不透明度、速度、字号、彩色），按 D 开关；
// 每集播放时按片名和集数查找 ----
const DANMAKU_NOT_FOUND = '这一集没有找到弹幕';
const DANMAKU_MODES = {
    off: { label: '关闭', perSecond: 0 },
    light: { label: '稀疏', perSecond: 1 },
    normal: { label: '适中', perSecond: 2 },
    dense: { label: '密集', perSecond: 4 },
    full: { label: '完整', perSecond: 12 }
};

function readDanmakuMode() {
    try { const mode = localStorage.getItem('danmakuMode'); return DANMAKU_MODES[mode] ? mode : 'normal'; } catch { return 'normal'; }
}

function danmakuTooltip() {
    const mode = readDanmakuMode();
    return mode === 'off' ? '关闭' : [DANMAKU_MODES[mode].label, danmakuState.status].filter(Boolean).join(' · ');
}

function renderDanmakuSetting() {
    danmakuPanel?.render();
    if (!danmakuPlugin || typeof art?.setting?.update !== 'function') return;
    try {
        art.setting.update({
            name: 'danmaku',
            html: '弹幕',
            tooltip: danmakuTooltip(),
            onClick() {
                art.setting.show = false;
                openDanmakuPanel();
                return danmakuTooltip();
            }
        });
    } catch (error) { console.warn('更新播放设置失败:', error); }
}

// 行数、字号等按播放器当前大小换算：全屏、横过来、窗口变化时重新算
function danmakuStyleOptions() {
    const style = window.DanmakuPanel?.readStyle?.();
    if (!style) return { speed: 7, opacity: 0.85, fontSize: isMobilePlaybackDevice() ? 14 : 24, margin: isMobilePlaybackDevice() ? [6, '50%'] : [10, '30%'] };
    return window.DanmakuPanel.pluginOptions(style, {
        height: art?.template?.$player?.clientHeight || 0,
        mobile: isMobilePlaybackDevice(),
        fullscreen: isPlayerFullscreenActive()
    });
}

function applyDanmakuStyle() {
    if (!danmakuPlugin) return;
    const visible = readDanmakuMode() !== 'off' && Boolean(danmakuState.result);
    try { danmakuPlugin.config({ ...danmakuStyleOptions(), visible }); } catch (error) { console.warn('弹幕样式更新失败:', error); }
}

function openDanmakuPanel() {
    if (!danmakuPanel) return;
    if (readDanmakuMode() !== 'off' && !danmakuState.key) loadDanmakuForCurrentEpisode();
    danmakuPanel.open();
}

if (typeof window.closeDanmakuPanel !== 'function') {
    window.closeDanmakuPanel = function () {
        if (danmakuPanel?.isOpen) {
            danmakuPanel.close();
            return true;
        }
        return false;
    };
}

function setupDanmaku() {
    if (danmakuCleanup) {
        danmakuCleanup();
        danmakuCleanup = null;
    }
    danmakuState.controller?.abort();
    danmakuState.generation++;
    Object.assign(danmakuState, { key: '', controller: null, result: null, status: '', breaks: [], timing: '', lastLazyCheck: 0 });
    danmakuPlugin = null;
    danmakuPanel?.destroy();
    danmakuPanel = null;
    if (!window.Danmaku || typeof window.artplayerPluginDanmuku !== 'function' || !art?.plugins) return;
    const mode = readDanmakuMode();
    if (mode !== 'off') danmakuState.lastOnMode = mode;
    danmakuPlugin = art.plugins.artplayerPluginDanmuku || art.plugins.add(window.artplayerPluginDanmuku({
        danmuku: [],
        emitter: false,
        ...danmakuStyleOptions(),
        antiOverlap: true,
        synchronousPlayback: true,
        visible: mode !== 'off'
    })).artplayerPluginDanmuku;
    if (window.DanmakuPanel && art.template?.$player) {
        danmakuPanel = window.DanmakuPanel.create({
            host: art.template.$player,
            isRotated: () => Boolean(art?.isRotate),
            getState: () => ({
                visible: readDanmakuMode() !== 'off',
                density: readDanmakuMode() === 'off' ? danmakuState.lastOnMode : readDanmakuMode(),
                autoFix: danmakuState.breaks.reduce((sum, ad) => sum + ad.duration, 0),
                summary: danmakuSummary()
            }),
            onStyle: () => { applyDanmakuStyle(); showDanmaku({ reset: true }); },
            onDensity: value => setDanmakuMode(value),
            onVisible: on => setDanmakuMode(on ? danmakuState.lastOnMode : 'off')
        });
    }
    const instance = art;
    let resizeTimer = null;
    const restyle = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(applyDanmakuStyle, 150); };
    instance.on('resize', restyle);
    instance.on('fullscreen', restyle);
    instance.on('fullscreenWeb', restyle);
    danmakuCleanup = () => {
        clearTimeout(resizeTimer);
        resizeTimer = null;
        instance.off?.('resize', restyle);
        instance.off?.('fullscreen', restyle);
        instance.off?.('fullscreenWeb', restyle);
    };
    instance.on('destroy', () => {
        if (danmakuCleanup) {
            danmakuCleanup();
            danmakuCleanup = null;
        }
    });
    renderDanmakuSetting();
}

// 资源站在视频里插播的广告：拿播放列表里各段的长度和平台正片时长比，认出来后弹幕跳过这些段
function hlsDiscontinuityBlocks() {
    if (!currentHls || currentHls.media !== art?.video) return [];
    const levels = currentHls.levels || [];
    const details = levels[currentHls.currentLevel]?.details || levels.find(level => level?.details)?.details;
    const blocks = new Map();
    for (const fragment of details?.fragments || []) {
        const block = blocks.get(fragment.cc);
        if (block) block.duration += fragment.duration;
        else blocks.set(fragment.cc, { start: fragment.start, duration: fragment.duration });
    }
    return [...blocks.values()];
}

function danmakuTiming() {
    const seconds = danmakuState.result?.seconds || 0;
    const breaks = seconds ? window.Danmaku.logic.adBreaks(hlsDiscontinuityBlocks(), seconds) : [];
    danmakuState.breaks = breaks;
    const colorful = window.DanmakuPanel?.readStyle?.().colorful !== false;
    return { breaks, colorful, signature: JSON.stringify([breaks, colorful]) };
}

// The plugin's load(list) appends to its queue and only load() with no argument clears it
// (back to the empty list it was created with), so a density change clears first and
// updates while segments arrive add only comments that are not queued yet.
function clearDanmaku() {
    danmakuState.queued.clear();
    return danmakuPlugin?.load();
}

function resetDanmakuState() {
    danmakuState.controller?.abort();
    danmakuState.generation++;
    Object.assign(danmakuState, { key: '', controller: null, result: null, status: '', breaks: [], timing: '', shownAt: 0, lastLazyCheck: 0 });
    clearDanmaku();
    danmakuPlugin?.hide?.();
}

async function showDanmaku({ reset = false } = {}) {
    const plugin = danmakuPlugin;
    if (!plugin) return;
    const generation = ++danmakuState.generation;
    const activeKey = danmakuState.key;
    const mode = readDanmakuMode();
    if (mode === 'off' || !danmakuState.result) {
        plugin.hide();
        return;
    }
    const timing = danmakuTiming();
    if (timing.signature !== danmakuState.timing) {
        danmakuState.timing = timing.signature;
        reset = true;
    }
    if (reset) {
        await clearDanmaku();
        if (generation !== danmakuState.generation || activeKey !== danmakuState.key || plugin !== danmakuPlugin) return;
    }
    const fresh = window.Danmaku.thin(danmakuState.result.raw, DANMAKU_MODES[mode].perSecond)
        .map(item => ({
            ...item,
            time: window.Danmaku.logic.videoTime(item.time, timing.breaks),
            color: timing.colorful ? item.color : undefined
        }))
        .filter(item => {
            const id = `${item.time}|${item.text}`;
            if (danmakuState.queued.has(id)) return false;
            danmakuState.queued.add(id);
            return true;
        });
    if (fresh.length) {
        await plugin.load(fresh);
        if (generation !== danmakuState.generation || activeKey !== danmakuState.key || plugin !== danmakuPlugin) return;
    }
    plugin.show();
    danmakuPanel?.render();
}

function setDanmakuMode(mode) {
    const next = DANMAKU_MODES[mode] ? mode : 'normal';
    try { localStorage.setItem('danmakuMode', next); } catch { /* storage blocked */ }
    if (next !== 'off') danmakuState.lastOnMode = next;
    showShortcutHint(next === 'off' ? '弹幕已关闭' : `弹幕：${DANMAKU_MODES[next].label}`, 'right');
    if (next !== 'off' && !danmakuState.key) loadDanmakuForCurrentEpisode();
    else showDanmaku({ reset: true });
    renderDanmakuSetting();
}

function toggleDanmaku() {
    setDanmakuMode(readDanmakuMode() === 'off' ? danmakuState.lastOnMode : 'off');
}

// Called when an episode's metadata is ready; a newer episode cancels a pending lookup.
function loadDanmakuForCurrentEpisode() {
    if (!danmakuPlugin) return;
    if (readDanmakuMode() === 'off') {
        // Forget the previous episode, so turning comments on later loads this one.
        danmakuState.controller?.abort();
        danmakuState.generation++;
        Object.assign(danmakuState, { key: '', controller: null, result: null, status: '', lastLazyCheck: 0 });
        clearDanmaku();
        return;
    }
    const params = new URLSearchParams(location.search);
    const year = params.get('year') || '';
    const key = [currentVideoTitle, year, currentEpisodeIndex].join('|');
    if (key === danmakuState.key) return;
    danmakuState.controller?.abort();
    danmakuState.generation++;
    const controller = new AbortController();
    Object.assign(danmakuState, { key, controller, result: null, status: '查找中…', breaks: [], timing: '', lastLazyCheck: 0 });
    clearDanmaku();
    renderDanmakuSetting();
    window.Danmaku.load({
        title: currentVideoTitle,
        year,
        kind: params.get('kind') || (currentEpisodes.length > 1 ? 'tv' : ''),
        index: currentEpisodeIndex,
        episodeName: currentEpisodeNames[currentEpisodeIndex] || '',
        duration: Number(art?.video?.duration) || 0,
        from: Number(art?.video?.currentTime) || 0,
        signal: controller.signal,
        // Show what has arrived (around the playback position first) at most every 2 seconds.
        onPartial: partial => {
            if (controller.signal.aborted || danmakuState.controller !== controller || danmakuState.key !== key) return;
            const now = performance.now();
            if (danmakuState.result && now - (danmakuState.shownAt || 0) < 2000) return;
            danmakuState.shownAt = now;
            danmakuState.result = partial;
            danmakuState.status = `${partial.siteName} 加载中…`;
            showDanmaku();
        }
    }).catch(() => null).then(result => {
        if (controller.signal.aborted || danmakuState.controller !== controller || danmakuState.key !== key) return;
        danmakuState.result = result;
        danmakuState.status = result ? `${result.siteName} ${result.raw.length.toLocaleString()} 条` : DANMAKU_NOT_FOUND;
        showDanmaku();
        renderDanmakuSetting();
    });
}

function danmakuSummary() {
    if (!danmakuPlugin) return '';
    if (readDanmakuMode() === 'off') return '关闭';
    const { result } = danmakuState;
    if (!result) return danmakuState.status || '';
    const shown = window.Danmaku.thin(result.raw, DANMAKU_MODES[readDanmakuMode()].perSecond).length;
    return `${result.siteName} · 显示 ${shown.toLocaleString()} / 共 ${result.raw.length.toLocaleString()} 条（${result.matched}）`;
}

// 「统计信息」：替换 ArtPlayer 自带的英文信息面板（它的关闭按钮会被画面点击抢走），右键菜单和播放设置里都能打开
function setupPlayerStats(host, reopen) {
    if (!window.PlayerStats) return;
    playerStats = window.PlayerStats.createPanel(host, {
        getVideo: () => art?.video,
        getHls: () => (currentHls?.media === art?.video ? currentHls : null),
        getTracker: () => statsTracker,
        getInfo: () => ({
            title: currentVideoTitle,
            episode: currentEpisodeCounterText(),
            source: getSourceDisplayName(new URLSearchParams(location.search).get('source') || '', ''),
            enhance: videoEnhancer?.describe() || '',
            danmaku: danmakuSummary()
        })
    });
    const toggle = () => playerStats?.toggle();
    try {
        art.contextmenu?.update?.({ name: 'info', index: 40, html: '统计信息', click(contextmenu) { toggle(); contextmenu.show = false; } });
    } catch (error) { console.warn('更新右键菜单失败:', error); }
    if (typeof art.setting?.update === 'function') {
        try {
            art.setting.update({ name: 'player-stats', html: '统计信息', tooltip: '网络 / 缓冲', onClick() { art.setting.show = false; toggle(); return '网络 / 缓冲'; } });
        } catch (error) { console.warn('更新播放设置失败:', error); }
    }
    if (reopen) playerStats.show();
}

// ---- 跳过片头片尾（按剧名记忆），在播放器设置面板中设置，全屏可用 ----
function resetEpisodePlaybackState() {
    skipState = { introDone: false, outroDone: false, preloaded: false, ready: false };
    nextEpisodePreloadController?.abort();
    nextEpisodePreloadController = null;
}

function getEffectiveEndTime() {
    const duration = Number(art?.video?.duration);
    return window.PlayerEnhancements.effectiveEndTime(duration, skipMarks);
}

function saveSkipMarks() {
    window.PlayerEnhancements.writeSkipMarks(currentVideoTitle, skipMarks);
    updateSkipSettings();
}

function updateSkipSettings() {
    if (!art?.setting || typeof art.setting.update !== 'function') return;
    const { formatClock } = window.PlayerEnhancements;
    const items = [
        {
            name: 'skip-enabled',
            html: '跳过片头片尾',
            switch: skipMarks.enabled,
            onSwitch(item) {
                skipMarks.enabled = !item.switch;
                window.PlayerEnhancements.writeSkipMarks(currentVideoTitle, skipMarks);
                showShortcutHint(skipMarks.enabled ? '已开启跳过片头片尾' : '已关闭跳过片头片尾', 'right');
                return skipMarks.enabled;
            }
        },
        {
            name: 'skip-intro',
            html: '设当前为片头结束',
            tooltip: skipMarks.intro ? formatClock(skipMarks.intro) : '未设置',
            onClick() {
                const time = Number(art.video.currentTime || 0);
                if (time < 5) {
                    showShortcutHint('请播放到片头结束处再设置', 'right');
                    return skipMarks.intro ? formatClock(skipMarks.intro) : '未设置';
                }
                skipMarks.intro = Math.round(time);
                skipMarks.enabled = true;
                skipState.introDone = true;
                saveSkipMarks();
                showShortcutHint(`片头结束：${formatClock(skipMarks.intro)}`, 'right');
                return formatClock(skipMarks.intro);
            }
        },
        {
            name: 'skip-outro',
            html: '设当前为片尾开始',
            tooltip: skipMarks.outro ? `最后 ${formatClock(skipMarks.outro)}` : '未设置',
            onClick() {
                const duration = Number(art.video.duration);
                const remaining = duration - Number(art.video.currentTime || 0);
                if (!Number.isFinite(remaining) || remaining < 5 || remaining > duration / 2) {
                    showShortcutHint('请播放到片尾开始处再设置', 'right');
                    return skipMarks.outro ? `最后 ${formatClock(skipMarks.outro)}` : '未设置';
                }
                skipMarks.outro = Math.round(remaining);
                skipMarks.enabled = true;
                saveSkipMarks();
                showShortcutHint(`片尾：最后 ${formatClock(skipMarks.outro)}`, 'right');
                return `最后 ${formatClock(skipMarks.outro)}`;
            }
        },
        {
            name: 'skip-clear',
            html: '清除片头片尾标记',
            tooltip: '',
            onClick() {
                skipMarks = { enabled: true, intro: 0, outro: 0 };
                saveSkipMarks();
                showShortcutHint('已清除片头片尾标记', 'right');
                return '';
            }
        }
    ];
    items.forEach(item => {
        try { art.setting.update(item); } catch (error) { console.warn('更新播放设置失败:', error); }
    });
}

// 每次播放进度更新：跳过片头/片尾，并在临近结尾时预加载下一集
function handlePlaybackProgress() {
    if (!art?.video || !skipState.ready) return;
    const time = Number(art.video.currentTime || 0);
    const duration = Number(art.video.duration);
    if (skipMarks.intro && time >= skipMarks.intro - 1) skipState.introDone = true;

    const action = window.PlayerEnhancements.skipAction({ time, duration, marks: skipMarks, ...skipState });
    if (action === 'intro') {
        skipState.introDone = true;
        art.currentTime = skipMarks.intro;
        showShortcutHint('已跳过片头', 'right');
    } else if (action === 'outro') {
        skipState.outroDone = true;
        if (autoplayEnabled && !nextEpisodeCard?.dismissed && currentEpisodeIndex < currentEpisodes.length - 1) {
            showShortcutHint('已跳过片尾', 'right');
            playNextEpisode();
            return;
        }
    }

    const endTime = getEffectiveEndTime();
    const nextUrl = currentEpisodes[currentEpisodeIndex + 1];
    if (!skipState.preloaded && nextUrl && time > 5 && Number.isFinite(endTime) && endTime - time <= 60) {
        skipState.preloaded = true;
        nextEpisodePreloadController = new AbortController();
        window.PlayerEnhancements.preloadEpisode(nextUrl, {
            signal: nextEpisodePreloadController.signal,
            playlistsOnly: isLowResourcePlaybackDevice()
        }).catch(() => {});
    }

    if (danmakuState.result?.loadAround && readDanmakuMode() !== 'off') {
        const now = Date.now();
        if (now - (danmakuState.lastLazyCheck || 0) >= 5000) {
            danmakuState.lastLazyCheck = now;
            const activeKey = danmakuState.key;
            danmakuState.result.loadAround(time, duration, updated => {
                if (danmakuState.key !== activeKey || danmakuState.result !== updated) return;
                danmakuState.status = `${updated.siteName} ${updated.raw.length.toLocaleString()} 条`;
                showDanmaku();
                renderDanmakuSetting();
            });
        }
    }
}

// ---- 宽屏双栏：播放器右侧常驻选集栏 ----
function updateSideEpisodes() {
    const stage = document.getElementById('playerStage');
    const aside = document.getElementById('sideEpisodes');
    if (!stage || !aside || !window.PlayerEnhancements) return;
    const hasEpisodes = currentEpisodes.length > 1;
    stage.classList.toggle('has-side-episodes', hasEpisodes);
    document.querySelector('main')?.classList.toggle('player-layout-wide', hasEpisodes);
    if (!hasEpisodes) return;
    if (!sideEpisodeList) {
        sideEpisodeList = window.PlayerEnhancements.createEpisodeList({
            container: aside,
            getEpisodes: () => currentEpisodes,
            getNames: () => currentEpisodeNames,
            getIndex: () => currentEpisodeIndex,
            isReversed: () => episodesReversed,
            onSelect: index => { if (index !== currentEpisodeIndex) playEpisode(index); }
        });
    }
    sideEpisodeList.render();
}

function toggleEpisodeDrawer() {
    if (!episodeDrawer) return;
    episodeDrawer.toggle();
    if (episodeDrawer.isOpen) art.controls.show = true;
}

function buildVideoControls() {
    return [
        {
            name: 'prev-episode',
            index: 8,
            position: 'left',
            html: playerControlIcon('prev'),
            tooltip: '上一集',
            click: playPreviousEpisode
        },
        {
            name: 'next-episode',
            index: 9,
            position: 'left',
            html: playerControlIcon('next'),
            tooltip: '下一集',
            click: playNextEpisode
        },
        {
            name: 'episodes',
            index: 9,
            position: 'right',
            html: '选集',
            tooltip: '选集',
            click: toggleEpisodeDrawer
        },
        buildPlaybackRateControl(window.PlayerEnhancements.readStoredRate()),
        {
            name: 'switch-resource',
            index: 11,
            position: 'right',
            html: playerControlIcon('resource'),
            tooltip: '切换资源',
            click: showSwitchResourceModal
        },
        {
            name: 'quality',
            index: 12,
            position: 'right',
            html: playerControlIcon('quality'),
            tooltip: '清晰度',
            selector: buildHlsQualityOptions(),
            onSelect(item) {
                return applyHlsQuality(item);
            }
        },
    ];
}

function getProgressPreviewTime(clientX, rect, duration) {
    if (!rect || !Number.isFinite(rect.width) || rect.width <= 0 || !Number.isFinite(duration) || duration <= 0) {
        return 0;
    }

    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return Math.min(duration, Math.max(0, ratio * duration));
}

function teardownProgressPreviewMedia() {
    if (progressPreviewStartTimer) {
        clearTimeout(progressPreviewStartTimer);
        progressPreviewStartTimer = null;
    }

    if (progressPreviewSeekTimer) {
        clearTimeout(progressPreviewSeekTimer);
        progressPreviewSeekTimer = null;
    }

    if (progressPreviewVideoCleanup) {
        progressPreviewVideoCleanup();
        progressPreviewVideoCleanup = null;
    }

    if (previewHls && previewHls.destroy) {
        try {
            previewHls.destroy();
        } catch (e) {
        }
    }
    previewHls = null;

    if (previewVideo) {
        try {
            previewVideo.removeAttribute('src');
            previewVideo.load();
            previewVideo.remove?.();
        } catch (e) {
        }
        previewVideo = null;
    }

    if (progressPreviewEl) {
        progressPreviewEl.classList.remove('has-video');
    }
}

function destroyProgressPreview() {
    if (progressPreviewCleanup) {
        progressPreviewCleanup();
        progressPreviewCleanup = null;
    }

    if (progressPreviewDestroyTimer) {
        clearTimeout(progressPreviewDestroyTimer);
        progressPreviewDestroyTimer = null;
    }

    teardownProgressPreviewMedia();
    progressPreviewFailedUrl = '';

    if (progressPreviewEl) {
        progressPreviewEl.remove();
        progressPreviewEl = null;
    }
}

function degradeProgressPreviewToTimeOnly() {
    progressPreviewFailedUrl = currentVideoUrl;
    teardownProgressPreviewMedia();
    if (progressPreviewEl) {
        progressPreviewEl.classList.add('is-time-only');
    }
}

function ensureProgressPreviewMedia(isMainReady) {
    if (!progressPreviewEl || previewVideo || !currentVideoUrl) return false;
    if (progressPreviewFailedUrl === currentVideoUrl) return false;
    if (typeof isMainReady === 'function' && !isMainReady()) return false;
    if (navigator.connection?.saveData
        || (typeof isLowResourcePlaybackDevice === 'function' && isLowResourcePlaybackDevice())
        || (typeof isMobilePlaybackDevice === 'function' && isMobilePlaybackDevice())) {
        progressPreviewEl.classList.add('is-time-only');
        return false;
    }

    previewVideo = document.createElement('video');
    const video = previewVideo;
    video.className = 'progress-preview-video';
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.crossOrigin = 'anonymous';
    const timeEl = progressPreviewEl.querySelector('.progress-preview-time');
    progressPreviewEl.classList.remove('has-video');
    progressPreviewEl.insertBefore(video, timeEl);

    const onLoadedData = () => {
        if (previewVideo === video && progressPreviewEl) {
            progressPreviewEl.classList.remove('is-time-only');
            progressPreviewEl.classList.add('has-video');
        }
    };
    const onError = () => {
        if (previewVideo === video) {
            degradeProgressPreviewToTimeOnly();
        }
    };
    video.addEventListener('loadeddata', onLoadedData);
    video.addEventListener('error', onError);
    progressPreviewVideoCleanup = () => {
        video.removeEventListener('loadeddata', onLoadedData);
        video.removeEventListener('error', onError);
    };

    if (isM3u8StreamUrl(currentVideoUrl) && typeof Hls !== 'undefined' && Hls.isSupported && Hls.isSupported()) {
        const previewLoader = adFilteringEnabled ? createPreviewHlsLoader() : null;
        previewHls = new Hls({
            loader: previewLoader || Hls.DefaultConfig.loader,
            enableWorker: true,
            lowLatencyMode: false,
            maxBufferLength: 8,
            maxMaxBufferLength: 15,
            maxBufferSize: 12 * 1000 * 1000,
            backBufferLength: 0
        });
        const hls = previewHls;
        if (Hls.Events?.ERROR) {
            hls.on(Hls.Events.ERROR, (_event, data) => {
                if (data?.fatal && previewHls === hls) {
                    degradeProgressPreviewToTimeOnly();
                }
            });
        }
        hls.loadSource(currentVideoUrl);
        hls.attachMedia(video);
    } else {
        video.src = currentVideoUrl;
    }
    return true;
}

function scheduleProgressPreviewSeek(time) {
    if (!previewVideo) return;

    if (progressPreviewSeekTimer) {
        clearTimeout(progressPreviewSeekTimer);
    }

    progressPreviewSeekTimer = setTimeout(() => {
        progressPreviewSeekTimer = null;
        const video = previewVideo;
        if (!video) return;
        try {
            if (Number.isFinite(time) && Math.abs((video.currentTime || 0) - time) > 1) {
                video.currentTime = Math.max(0, time);
            }
        } catch (e) {
        }
    }, 180);
}

function setupProgressPreview() {
    destroyProgressPreview();

    if (!art || !art.video) return;

    const progressBar = document.querySelector('#player .art-control-progress') ||
        document.querySelector('#player .art-progress');
    // 挂在播放器本体上：全屏的是它，挂在外层容器上全屏时会看不见、却仍在后台下载预览分片
    const playerEl = art.template?.$player || document.getElementById('player');
    if (!progressBar || !playerEl) return;

    const mainVideo = art.video;
    let mainVideoBuffering = false;
    let latestPreviewTime = 0;
    const onMainBuffering = () => { mainVideoBuffering = true; };
    const onMainReady = () => { mainVideoBuffering = false; };
    const isMainVideoReady = () => Boolean(
        mainVideo
        && Number(mainVideo.readyState || 0) >= 2
        && !mainVideo.seeking
        && !mainVideoBuffering
    );

    mainVideo.addEventListener?.('waiting', onMainBuffering);
    mainVideo.addEventListener?.('stalled', onMainBuffering);
    mainVideo.addEventListener?.('playing', onMainReady);
    mainVideo.addEventListener?.('canplay', onMainReady);
    mainVideo.addEventListener?.('canplaythrough', onMainReady);
    mainVideo.addEventListener?.('seeked', onMainReady);

    progressPreviewEl = document.createElement('div');
    progressPreviewEl.className = 'progress-preview is-time-only';
    progressPreviewEl.innerHTML = '<div class="progress-preview-fallback">预览加载中</div><div class="progress-preview-time">00:00</div>';
    playerEl.appendChild(progressPreviewEl);

    const timeEl = progressPreviewEl.querySelector('.progress-preview-time');
    const fallbackEl = progressPreviewEl.querySelector('.progress-preview-fallback');

    function updatePreview(clientX) {
        // 横过来的网页全屏里坐标方向不同，不显示预览（拖动进度本身由播放器处理）
        if (art?.isRotate) return;
        if (progressPreviewDestroyTimer) {
            clearTimeout(progressPreviewDestroyTimer);
            progressPreviewDestroyTimer = null;
        }
        const rect = progressBar.getBoundingClientRect();
        const duration = Number(art.duration || art.video.duration || 0);
        const previewTime = getProgressPreviewTime(clientX, rect, duration);
        latestPreviewTime = previewTime;
        const playerRect = playerEl.getBoundingClientRect();
        const offsetX = Math.min(playerRect.width - 80, Math.max(80, clientX - playerRect.left));

        if (timeEl) timeEl.textContent = formatTime(previewTime);
        progressPreviewEl.style.left = `${offsetX}px`;
        progressPreviewEl.classList.add('show');

        if (previewVideo && progressPreviewFailedUrl !== currentVideoUrl) {
            scheduleProgressPreviewSeek(previewTime);
            return;
        }

        progressPreviewEl.classList.add('is-time-only');
        const skipPreviewMedia = Boolean(
            navigator.connection?.saveData
            || (typeof isLowResourcePlaybackDevice === 'function' && isLowResourcePlaybackDevice())
            || (typeof isMobilePlaybackDevice === 'function' && isMobilePlaybackDevice())
        );
        if (progressPreviewFailedUrl === currentVideoUrl || !isMainVideoReady() || skipPreviewMedia) {
            if (progressPreviewStartTimer) {
                clearTimeout(progressPreviewStartTimer);
                progressPreviewStartTimer = null;
            }
            return;
        }

        if (progressPreviewStartTimer) {
            clearTimeout(progressPreviewStartTimer);
        }
        progressPreviewStartTimer = setTimeout(() => {
            progressPreviewStartTimer = null;
            if (!progressPreviewEl || !progressPreviewEl.classList.contains('show')) return;
            if (!isMainVideoReady() || skipPreviewMedia) {
                progressPreviewEl.classList.add('is-time-only');
                return;
            }
            if (ensureProgressPreviewMedia(isMainVideoReady)) {
                if (fallbackEl) fallbackEl.textContent = '预览加载中';
                progressPreviewEl.classList.remove('is-time-only');
                scheduleProgressPreviewSeek(latestPreviewTime);
            }
        }, 200);
    }

    function handlePointerMove(event) {
        updatePreview(event.clientX);
    }

    function handleTouchMove(event) {
        if (event.touches && event.touches[0]) {
            updatePreview(event.touches[0].clientX);
        }
    }

    function hidePreview() {
        if (progressPreviewStartTimer) {
            clearTimeout(progressPreviewStartTimer);
            progressPreviewStartTimer = null;
        }
        if (progressPreviewSeekTimer) {
            clearTimeout(progressPreviewSeekTimer);
            progressPreviewSeekTimer = null;
        }
        if (progressPreviewEl) {
            progressPreviewEl.classList.remove('show');
        }
        if (progressPreviewDestroyTimer) {
            clearTimeout(progressPreviewDestroyTimer);
        }
        progressPreviewDestroyTimer = setTimeout(() => {
            progressPreviewDestroyTimer = null;
            teardownProgressPreviewMedia();
        }, 3000);
    }

    progressBar.addEventListener('pointermove', handlePointerMove);
    progressBar.addEventListener('touchmove', handleTouchMove, { passive: true });
    progressBar.addEventListener('pointerleave', hidePreview);
    progressBar.addEventListener('mouseleave', hidePreview);
    progressBar.addEventListener('touchend', hidePreview);
    progressBar.addEventListener('touchcancel', hidePreview);

    progressPreviewCleanup = () => {
        mainVideo.removeEventListener?.('waiting', onMainBuffering);
        mainVideo.removeEventListener?.('stalled', onMainBuffering);
        mainVideo.removeEventListener?.('playing', onMainReady);
        mainVideo.removeEventListener?.('canplay', onMainReady);
        mainVideo.removeEventListener?.('canplaythrough', onMainReady);
        mainVideo.removeEventListener?.('seeked', onMainReady);
        progressBar.removeEventListener('pointermove', handlePointerMove);
        progressBar.removeEventListener('touchmove', handleTouchMove);
        progressBar.removeEventListener('pointerleave', hidePreview);
        progressBar.removeEventListener('mouseleave', hidePreview);
        progressBar.removeEventListener('touchend', hidePreview);
        progressBar.removeEventListener('touchcancel', hidePreview);
    };
}

// 初始化页面内容
async function initializePageContent() {
    await window.waitForPasswordReady?.();
    if (typeof isPasswordVerified === 'function' && !isPasswordVerified()) {
        setPlayerLoading(false);
        return;
    }
    if (pageInitialized) return;
    pageInitialized = true;

    if (window.QuickPlay && !await QuickPlay.prepare()) {
        pageInitialized = false;
        return;
    }

    // 解析URL参数
    const urlParams = new URLSearchParams(window.location.search);
    let videoUrl = urlParams.get('url');
    const videoId = urlParams.get('id');
    const title = urlParams.get('title');
    const sourceCode = urlParams.get('source');
    let index = parseInt(urlParams.get('index') || '0');
    const episodesList = urlParams.get('episodes'); // 从URL获取集数信息
    // 解决历史记录问题：检查URL是否是player.html开头的链接
    // 如果是，说明这是历史记录重定向，需要解析真实的视频URL
    if (videoUrl && videoUrl.includes('player.html')) {
        try {
            // 尝试从嵌套URL中提取真实的视频链接
            const nestedUrlParams = new URLSearchParams(videoUrl.split('?')[1]);
            // 从嵌套参数中获取真实视频URL
            const nestedVideoUrl = nestedUrlParams.get('url');
            // 检查嵌套URL是否包含播放位置信息
            const nestedPosition = nestedUrlParams.get('position');
            const nestedIndex = nestedUrlParams.get('index');
            const nestedTitle = nestedUrlParams.get('title');

            if (nestedVideoUrl) {
                videoUrl = nestedVideoUrl;

                // 更新当前URL参数
                const url = new URL(window.location.href);
                url.searchParams.set('url', nestedVideoUrl);
                if (!urlParams.has('position') && nestedPosition) {
                    url.searchParams.set('position', nestedPosition);
                }
                if (!urlParams.has('index') && nestedIndex) {
                    url.searchParams.set('index', nestedIndex);
                }
                if (!urlParams.has('title') && nestedTitle) {
                    url.searchParams.set('title', nestedTitle);
                }
                // 替换当前URL
                window.history.replaceState({}, '', url);
            } else {
                showError('历史记录链接无效，请返回首页重新访问');
            }
        } catch (e) {
        }
    }

    // 保存当前视频URL
    currentVideoUrl = videoUrl || '';

    // 从localStorage获取数据
    currentVideoTitle = title || localStorage.getItem('currentVideoTitle') || '未知视频';
    currentEpisodeIndex = index;

    // 设置自动连播开关状态
    autoplayEnabled = localStorage.getItem('autoplayEnabled') !== 'false'; // 默认为true
    const autoplayToggle = document.getElementById('autoplayToggle');
    if (autoplayToggle) autoplayToggle.checked = autoplayEnabled;

    // 获取广告过滤设置
    adFilteringEnabled = localStorage.getItem(PLAYER_CONFIG.adFilteringStorage) !== 'false'; // 默认为true

    // 监听自动连播开关变化（使用 onchange 避免重试初始化时重复绑定）
    if (autoplayToggle) {
        autoplayToggle.onchange = function (e) {
            autoplayEnabled = e.target.checked;
            localStorage.setItem('autoplayEnabled', autoplayEnabled);
        };
    }

    // A shared localStorage episode list can belong to another browser tab.
    // Accept only the list for this tab and exact source/video/URL.
    try {
        const context = window.EpisodeContext?.read({source:sourceCode, id:videoId, url:videoUrl});
        if (context) {
            currentEpisodes = context.episodes;
            currentEpisodeNames = context.episodeNames || [];
        } else if (episodesList) {
            const fromUrl = JSON.parse(decodeURIComponent(episodesList));
            currentEpisodes = Array.isArray(fromUrl) && fromUrl.includes(videoUrl) ? fromUrl : [];
        } else if (!sourceCode && !videoId) {
            const legacy = JSON.parse(localStorage.getItem('currentEpisodes') || '[]');
            currentEpisodes = Array.isArray(legacy) && legacy.includes(videoUrl) ? legacy : [];
        }
        if (!currentEpisodes.length && videoId && sourceCode && isDirectPlayableVideoUrl(videoUrl)) {
            // Shared links/new tabs have no session cache: verify episodes against the source detail.
            try {
                const params = getDetailApiParamsForSource(sourceCode);
                if (!params) {
                    console.warn('当前片源配置已失效，跳过集数同步');
                } else {
                    let detail = null;
                    if (typeof window.fetchVodDetail === 'function') {
                        detail = await window.fetchVodDetail(sourceCode, videoId, { timeoutMs: 6500 });
                    } else {
                        const detailGuard = window.SourceUtils.linkSignals(null, 6500);
                        try {
                            const detailUrl = `/api/detail?id=${encodeURIComponent(videoId)}${params}`;
                            const response = await fetch(detailUrl, { signal: detailGuard.signal });
                            if (response.status === 401) {
                                setPlayerLoading(false);
                                if (isSameOriginAuthUrl(response.url || detailUrl)) window.handleAuthExpired?.();
                                pageInitialized = false;
                                return;
                            }
                            if (response.ok) detail = await response.json();
                        } finally {
                            detailGuard.dispose();
                        }
                    }
                    if (detail?.episodes?.includes(videoUrl)) {
                        currentEpisodes = detail.episodes;
                        currentEpisodeNames = detail.episodeNames || [];
                        window.EpisodeContext?.write({source:sourceCode, id:videoId, episodes:currentEpisodes, episodeNames:currentEpisodeNames});
                    }
                }
            } catch (error) {
                if (error?.status === 401) {
                    setPlayerLoading(false);
                    pageInitialized = false;
                    return;
                }
                console.warn('无法同步集数，仍可播放当前视频:', error);
            }
        }
        if (!currentEpisodes.length && videoUrl) currentEpisodes = [videoUrl];
        index = currentEpisodes.indexOf(videoUrl) >= 0 ? currentEpisodes.indexOf(videoUrl) : 0;
        currentEpisodeIndex = index;
        episodesReversed = localStorage.getItem('episodesReversed') === 'true';
    } catch (error) {
        currentEpisodes = videoUrl ? [videoUrl] : [];
        currentEpisodeNames = [];
        currentEpisodeIndex = 0;
        episodesReversed = false;
    }

    if (!isDirectPlayableVideoUrl(videoUrl) && videoId && sourceCode) {
        try {
            const resolved = await resolvePlayableEpisodeFromDetail(videoId, sourceCode, currentEpisodeIndex);
            if (resolved) {
                videoUrl = resolved.url;
                currentVideoUrl = resolved.url;
                currentEpisodes = resolved.episodes;
                currentEpisodeIndex = resolved.index;
                localStorage.setItem('currentEpisodes', JSON.stringify(currentEpisodes));
                window.EpisodeContext?.write({source:sourceCode, id:videoId, episodes:currentEpisodes});
                localStorage.setItem('currentEpisodeIndex', currentEpisodeIndex);

                const newUrl = new URL(window.location.href);
                newUrl.searchParams.set('url', resolved.url);
                newUrl.searchParams.set('index', resolved.index);
                window.history.replaceState({}, '', newUrl);
            } else {
                showError('当前播放地址不是可直接播放的视频链接，请切换资源或重新进入播放页');
                return;
            }
        } catch (error) {
            if (error?.status === 401) {
                setPlayerLoading(false);
                pageInitialized = false;
                return;
            }
            console.error('自动修正播放地址失败:', error);
            showError('播放地址解析失败，请切换资源或重新进入播放页');
            return;
        }
    }

    // 设置页面标题
    document.title = currentVideoTitle + ' - LibreTV播放器';
    document.getElementById('videoTitle').textContent = currentVideoTitle;

    // 初始化播放器
    if (videoUrl) {
        initPlayer(videoUrl);
    } else {
        showError('无效的视频链接');
    }

    // 渲染源信息
    renderResourceInfoBar();

    // 更新集数信息
    updateEpisodeInfo();

    // 渲染集数列表
    renderEpisodes();

    // 更新按钮状态
    updateButtonStates();

    // Metadata and recommendations wait for first playing (or 3s fallback) to avoid competing with initial HLS segments.
    scheduleRecommendationsLoad();

    // 更新排序按钮状态
    updateOrderButton();

    // 添加键盘快捷键事件监听
    document.addEventListener('keydown', handleKeyboardShortcuts);
    document.addEventListener('keyup', handleKeyboardShortcutRelease);
    // 窗口失焦时收不到 keyup，按住 → 的 3 倍速需要恢复
    window.addEventListener('blur', () => { if (arrowBoostRate !== null || arrowHoldTimer) stopArrowBoost(); });

    // 添加页面离开事件监听，保存播放位置
    window.addEventListener('beforeunload', saveCurrentProgress);
    window.addEventListener('pagehide', () => {
        saveCurrentProgress();
        flushPendingHistorySave();
        clearDeferredRecommendationsLoad();
        window.PlayerRecommendations?.abort?.();
        window.LibreTVCast?.keepScreenOn?.(false);
    });

    // 新增：页面隐藏（切后台/切标签）时也保存
    document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden') {
            saveCurrentProgress();
            flushPendingHistorySave();
        }
    });
}

function clearDeferredRecommendationsLoad() {
    if (recommendationsLoadTimer) {
        clearTimeout(recommendationsLoadTimer);
        recommendationsLoadTimer = null;
    }
    if (recommendationsPlayingCleanup) {
        recommendationsPlayingCleanup();
        recommendationsPlayingCleanup = null;
    }
}

function scheduleRecommendationsLoad(options = {}) {
    const force = Boolean(options?.force);
    if (!window.PlayerRecommendations?.load) return;
    if (!force && recommendationsLoadTriggered) return;
    scheduleRecommendationsLoad._force = Boolean(scheduleRecommendationsLoad._force) || force;
    if (force) recommendationsLoadTriggered = false;
    clearDeferredRecommendationsLoad();
    const trigger = () => {
        if (recommendationsLoadTriggered && !scheduleRecommendationsLoad._force) return;
        const shouldForce = Boolean(scheduleRecommendationsLoad._force);
        recommendationsLoadTriggered = true;
        scheduleRecommendationsLoad._force = false;
        clearDeferredRecommendationsLoad();
        void window.PlayerRecommendations?.load(shouldForce);
    };
    const video = art?.video;
    if (video && typeof video.addEventListener === 'function') {
        const onFirstPlaying = () => trigger();
        video.addEventListener('playing', onFirstPlaying, { once: true });
        recommendationsPlayingCleanup = () => video.removeEventListener?.('playing', onFirstPlaying);
    }
    recommendationsLoadTimer = setTimeout(trigger, 3000);
}

// 处理键盘快捷键
let arrowHoldTimer = null; // 按住 → 键超过 350ms 进入 3 倍速
let arrowBoostRate = null; // 按住 → 键期间的原始倍速
let shortcutHelp = null;

function isTypingTarget(target) {
    return Boolean(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable));
}

function flushPendingHistorySave() {
    const hasPendingTimer = Boolean(saveHistoryTimer);
    if (saveHistoryTimer) {
        clearTimeout(saveHistoryTimer);
        saveHistoryTimer = null;
    }
    const ended = typeof videoHasEnded !== 'undefined' && videoHasEnded;
    if (ended) return;
    if ((hasPendingTimer || (art?.video?.currentTime >= 1)) && typeof saveToHistory === 'function') {
        saveToHistory();
    }
}

function hasVisiblePlayerModal({ includeDanmaku = false } = {}) {
    if (typeof document === 'undefined') return false;
    const isModalVisible = typeof window !== 'undefined' && typeof window.SourceUtils?.isElementVisible === 'function'
        ? window.SourceUtils.isElementVisible
        : (typeof window !== 'undefined' && typeof window.isElementVisible === 'function'
            ? window.isElementVisible
            : el => Boolean(el && !el.hidden && el.style?.display !== 'none' && (el.style?.display || !el.classList?.contains?.('hidden'))));
    const isEffectivelyVisible = el => {
        if (!el) return false;
        let node = el;
        while (node && node.nodeType !== 9) {
            if (!isModalVisible(node)) return false;
            node = node.parentElement;
        }
        return true;
    };
    if (typeof document.querySelectorAll === 'function') {
        const selector = includeDanmaku
            ? '[aria-modal="true"], .cast-panel-backdrop, .danmaku-panel'
            : '[aria-modal="true"], .cast-panel-backdrop';
        const modalNodes = document.querySelectorAll(selector);
        for (const node of modalNodes) {
            if (isEffectivelyVisible(node)) return true;
        }
    }
    if (typeof document.getElementById === 'function') {
        if (['modal', 'passwordModal', 'messageBoxModal'].some(id => isEffectivelyVisible(document.getElementById(id)))) return true;
    }
    return false;
}

function stopArrowBoost() {
    const hadTimer = Boolean(arrowHoldTimer);
    clearTimeout(arrowHoldTimer);
    arrowHoldTimer = null;
    const hadBoost = arrowBoostRate !== null;
    if (hadBoost && art) {
        art.playbackRate = arrowBoostRate;
        showShortcutHint(`${arrowBoostRate === 1 ? '正常' : arrowBoostRate + ' 倍'}速度`, 'right');
    }
    arrowBoostRate = null;
    if (hadBoost || hadTimer || (typeof temporaryRateActive !== 'undefined' && temporaryRateActive)) {
        setTimeout(() => { temporaryRateActive = false; }, 50);
    }
}

function handleKeyboardShortcuts(e) {
    // 忽略输入框中的按键事件，或顶层弹窗/模态浮层可见时的穿透按键
    if (isTypingTarget(e.target)) return;
    if (typeof hasVisiblePlayerModal === 'function') {
        if (hasVisiblePlayerModal()) return;
    } else if (typeof document !== 'undefined') {
        const isModalVisible = typeof window !== 'undefined' && typeof window.SourceUtils?.isElementVisible === 'function'
            ? window.SourceUtils.isElementVisible
            : (typeof window !== 'undefined' && typeof window.isElementVisible === 'function'
                ? window.isElementVisible
                : el => Boolean(el && !el.hidden && el.style?.display !== 'none' && (el.style?.display || !el.classList?.contains?.('hidden'))));
        const isEffectivelyVisible = el => {
            if (!el) return false;
            let node = el;
            while (node && node.nodeType !== 9) {
                if (!isModalVisible(node)) return false;
                node = node.parentElement;
            }
            return true;
        };
        if (typeof document.querySelectorAll === 'function') {
            for (const node of document.querySelectorAll('[aria-modal="true"], .cast-panel-backdrop')) {
                if (isEffectivelyVisible(node)) return;
            }
        }
        if (typeof document.getElementById === 'function' && ['modal', 'passwordModal', 'messageBoxModal'].some(id => isEffectivelyVisible(document.getElementById(id)))) {
            return;
        }
    }

    // Alt + Enter = 切换全屏（由快捷键映射处理）
    const action = window.PlayerEnhancements.shortcutAction(e);
    if (!action || !art) return;

    // 按住时浏览器会重复触发 keydown，只处理第一次（暂停态按住 → 允许连续快进 5 秒）
    const allowPausedSeekRepeat = action.type === 'seek-forward-hold' && Boolean(art.video?.paused);
    if (e.repeat && action.type !== 'volume' && action.type !== 'seek' && !allowPausedSeekRepeat) {
        e.preventDefault();
        return;
    }

    const { clampSeek, stepRate, storeRate } = window.PlayerEnhancements;
    switch (action.type) {
        case 'toggle':
            art.toggle();
            showShortcutHint(art.video.paused ? '已暂停' : '继续播放', 'play');
            break;
        case 'seek':
            art.currentTime = clampSeek(art.currentTime, action.delta, art.duration);
            showShortcutHint(`${action.delta < 0 ? '快退' : '快进'} ${Math.abs(action.delta)} 秒`, action.delta < 0 ? 'left' : 'right');
            break;
        case 'seek-forward-hold':
            // 暂停态直接执行 5 秒快进，避免长按定时器因 paused 清空自身而吞掉快进
            if (art.video?.paused) {
                clearTimeout(arrowHoldTimer);
                arrowHoldTimer = null;
                art.currentTime = clampSeek(art.currentTime, 5, art.duration);
                showShortcutHint('快进 5 秒', 'right');
                break;
            }
            // 短按 → 快进 5 秒（在松开时执行），按住超过 350ms 则 3 倍速播放直到松开
            clearTimeout(arrowHoldTimer);
            arrowHoldTimer = setTimeout(() => {
                arrowHoldTimer = null;
                if (!art) return;
                if (art.video?.paused) {
                    art.currentTime = clampSeek(art.currentTime, 5, art.duration);
                    showShortcutHint('快进 5 秒', 'right');
                    return;
                }
                temporaryRateActive = true;
                arrowBoostRate = art.playbackRate || 1;
                art.playbackRate = 3;
                showShortcutHint('3 倍速播放中', 'right');
            }, 350);
            break;
        case 'volume': {
            const volume = Math.max(0, Math.min(1, Math.round(((art.volume || 0) + action.delta) * 10) / 10));
            art.volume = volume;
            if (volume > 0 && art.muted) art.muted = false;
            showShortcutHint(`音量 ${Math.round(volume * 100)}%`, action.delta > 0 ? 'up' : 'down');
            break;
        }
        case 'mute':
            art.muted = !art.muted;
            showShortcutHint(art.muted ? '已静音' : '已取消静音', 'down');
            break;
        case 'episode':
            if (action.delta > 0 && currentEpisodeIndex < currentEpisodes.length - 1) {
                playNextEpisode();
                showShortcutHint('下一集', 'right');
            } else if (action.delta < 0 && currentEpisodeIndex > 0) {
                playPreviousEpisode();
                showShortcutHint('上一集', 'left');
            } else {
                showShortcutHint(action.delta > 0 ? '已是最后一集' : '已是第一集', action.delta > 0 ? 'right' : 'left');
            }
            break;
        case 'rate': {
            const rate = stepRate(art.playbackRate || 1, action.delta);
            art.playbackRate = rate;
            storeRate(rate);
            showShortcutHint(`${rate === 1 ? '正常' : rate + ' 倍'}速度`, action.delta > 0 ? 'up' : 'down');
            break;
        }
        case 'seek-percent':
            if (Number.isFinite(art.duration) && art.duration > 0) {
                art.currentTime = art.duration * action.value / 100;
                showShortcutHint(`跳到 ${action.value}%`, 'right');
            }
            break;
        case 'fullscreen':
            toggleFullscreenMode();
            break;
        case 'web-fullscreen':
            if (isMobilePlaybackDevice()) return;
            art.fullscreenWeb = !art.fullscreenWeb;
            break;
        case 'help':
            shortcutHelp?.toggle();
            break;
        case 'danmaku':
            toggleDanmaku();
            break;
        case 'escape':
            if (shortcutHelp?.isOpen) shortcutHelp.close();
            else if (typeof playerStats !== 'undefined' && playerStats?.isOpen) playerStats.hide();
            else if (typeof window !== 'undefined' && window.closeDanmakuPanel?.()) break;
            else if (episodeDrawer?.isOpen) episodeDrawer.close();
            else return;
            break;
        default:
            return;
    }
    e.preventDefault();
}

function handleKeyboardShortcutRelease(e) {
    if (e.key !== 'ArrowRight' || e.altKey) return;
    const modalOpen = typeof hasVisiblePlayerModal === 'function' && hasVisiblePlayerModal();
    if (arrowBoostRate !== null) {
        stopArrowBoost();
        if (!isTypingTarget(e.target) && !modalOpen) e.preventDefault?.();
        return;
    }
    if (isTypingTarget(e.target) || modalOpen) {
        if (arrowHoldTimer) {
            clearTimeout(arrowHoldTimer);
            arrowHoldTimer = null;
        }
        return;
    }
    if (!art) return;
    if (arrowHoldTimer) {
        clearTimeout(arrowHoldTimer);
        arrowHoldTimer = null;
        art.currentTime = window.PlayerEnhancements.clampSeek(art.currentTime, 5, art.duration);
        showShortcutHint('快进 5 秒', 'right');
        e.preventDefault?.();
    }
}

// 显示快捷键提示
function showShortcutHint(text, direction) {
    const hintElement = document.getElementById('shortcutHint');
    const textElement = document.getElementById('shortcutText');
    const iconElement = document.getElementById('shortcutIcon');

    // 清除之前的超时
    if (shortcutHintTimeout) {
        clearTimeout(shortcutHintTimeout);
    }

    // 设置文本和图标方向
    textElement.textContent = text;

    if (direction === 'left') {
        iconElement.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7"></path>';
    } else if (direction === 'right') {
        iconElement.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"></path>';
    }  else if (direction === 'up') {
        iconElement.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 15l7-7 7 7"></path>';
    } else if (direction === 'down') {
        iconElement.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>';
    } else if (direction === 'fullscreen') {
        iconElement.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5v-4m0 4h-4m4 0l-5-5"></path>';
    } else if (direction === 'play') {
        iconElement.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 3l14 9-14 9V3z"></path>';
    }

    // 显示提示
    hintElement.classList.add('show');

    // 两秒后隐藏
    shortcutHintTimeout = setTimeout(() => {
        hintElement.classList.remove('show');
    }, 2000);
}

function runProgrammaticPause(fn, video = art?.video) {
    if (video && video.paused === false) {
        ignoreNextPauseEvent = true;
    }
    programmaticPauseDepth += 1;
    try {
        return fn();
    } finally {
        programmaticPauseDepth = Math.max(0, programmaticPauseDepth - 1);
    }
}

function loadM3u8IntoVideo(video, url, hlsConfig, switchToken) {
    if (!video || switchToken !== episodeSwitchToken) return;
    if (typeof Hls === 'undefined' || (typeof Hls.isSupported === 'function' && !Hls.isSupported())) {
        if (typeof video.canPlayType === 'function' && video.canPlayType('application/vnd.apple.mpegurl')) {
            prepareVideoForNativeCast(video, url);
            video.src = url;
            video.load();
            if (!initialAutoplayAttempted && !userPaused) {
                initialAutoplayAttempted = true;
                tryStartPlayback();
            }
            return;
        }

        showError(classifyPlaybackError(null, { browserUnsupported: true, url }));
        return;
    }

    // 清理之前的HLS实例及其绑定在 video 上的监听器
    destroyCurrentHls();
    if (switchToken !== episodeSwitchToken) return;

    // 创建新的HLS实例
    const hls = new Hls(hlsConfig);
    currentHls = hls;
    const tracker = window.PlayerStats?.createTracker() || null;
    statsTracker = tracker;
    updateHlsQualityControl();

    // 跟踪是否已经显示错误
    let errorDisplayed = false;
    // 跟踪是否有错误发生
    let errorCount = 0;
    const createRecovery = options => (typeof window.PlayerEnhancements?.createPlaybackRecovery === 'function'
        ? window.PlayerEnhancements.createPlaybackRecovery(options)
        : { next: () => ({ action: 'giveUp' }), progress() {}, reset() {} });
    const recovery = createRecovery();
    const startupRecovery = createRecovery({ maxNetworkRetries: 2, maxMediaRecoveries: 3 });
    playbackRecovery = recovery;
    playbackNotice?.hide();
    // 跟踪视频是否开始播放
    let playbackStarted = false;
    // 跟踪视频是否出现bufferAppendError
    let bufferAppendErrorCount = 0;

    const onHlsPlaying = function () {
        if (currentHls !== hls || switchToken !== episodeSwitchToken) return;
        playbackStarted = true;
        playbackNotice?.hide();
        if (loadingHintTimer) {
            clearTimeout(loadingHintTimer);
            loadingHintTimer = null;
        }
        setPlayerLoading(false);
        const errorEl = document.getElementById('error');
        if (errorEl) errorEl.style.display = 'none';
    };
    const onHlsTimeUpdate = function () {
        if (currentHls !== hls || switchToken !== episodeSwitchToken) return;
        if (video.currentTime > 1) {
            // 视频进度超过1秒，隐藏错误（如果存在）
            const errorEl = document.getElementById('error');
            if (errorEl) errorEl.style.display = 'none';
        }
    };
    video.addEventListener('playing', onHlsPlaying);
    video.addEventListener('timeupdate', onHlsTimeUpdate);
    hlsVideoListenersCleanup = () => {
        video.removeEventListener('playing', onHlsPlaying);
        video.removeEventListener('timeupdate', onHlsTimeUpdate);
    };

    hls.loadSource(url);
    hls.attachMedia(video);

    prepareVideoForNativeCast(video, url);

    hls.on(Hls.Events.MANIFEST_PARSED, function () {
        if (currentHls !== hls || switchToken !== episodeSwitchToken) return;
        updateHlsQualityControl();
        if (!initialAutoplayAttempted && !userPaused) {
            initialAutoplayAttempted = true;
            tryStartPlayback();
        }
    });

    hls.on(Hls.Events.ERROR, function (event, data) {
        if (currentHls !== hls) return;
        if (data?.response?.code === 401) {
            const failedUrl = data?.context?.url || data?.networkDetails?.responseURL || data?.frag?.url || url;
            if (isSameOriginAuthUrl(failedUrl)) {
                hls.stopLoad?.();
                setPlayerLoading(false);
                window.handleAuthExpired?.();
                return;
            }
        }

        // 开播后的致命错误：hls.js 已停止加载，必须主动恢复，否则会一直转圈
        if (data.fatal && playbackStarted) {
            recoverMidPlayback(hls, recovery, data);
            return;
        }

        // 处理非致命 bufferAppendError
        if (!data.fatal && data.details === 'bufferAppendError') {
            bufferAppendErrorCount++;
            // 如果视频已经开始播放，则忽略这个错误
            if (playbackStarted) {
                return;
            }

            // 如果出现多次bufferAppendError但视频未播放，尝试恢复
            if (bufferAppendErrorCount >= 3) {
                hls.recoverMediaError();
            }
        }

        // 如果是致命错误，且视频未播放
        if (data.fatal && !playbackStarted) {
            errorCount++;
            const classifiedError = classifyPlaybackError(data, { url });
            const statusCode = data?.response?.code;
            if (errorDisplayed) return;
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR && (statusCode === 401 || statusCode === 403 || statusCode === 404)) {
                errorDisplayed = true;
                showError(classifiedError);
                return;
            }
            const recoveryType = data.type === Hls.ErrorTypes.NETWORK_ERROR
                ? 'networkError'
                : data.type === Hls.ErrorTypes.MEDIA_ERROR
                    ? 'mediaError'
                    : data.type;
            const step = typeof startupRecovery?.next === 'function'
                ? startupRecovery.next(recoveryType)
                : { action: 'giveUp' };
            if (step.action === 'startLoad') {
                clearTimeout(hlsNetworkRetryTimer);
                hlsNetworkRetryTimer = setTimeout(() => {
                    hlsNetworkRetryTimer = null;
                    if (currentHls === hls && !playbackStarted && !errorDisplayed) {
                        hls.startLoad();
                    }
                }, step.delay);
            } else if (step.action === 'recoverMedia') {
                hls.recoverMediaError();
            } else if (step.action === 'swapAudioCodec') {
                hls.swapAudioCodec();
                hls.recoverMediaError();
            } else {
                errorDisplayed = true;
                showError(classifiedError);
            }
        }
    });

                // 监听分段加载事件
    hls.on(Hls.Events.FRAG_LOADED, function (event, data) {
        if (currentHls !== hls || switchToken !== episodeSwitchToken) return;
        if (recovery) recovery._notFoundRetries = 0;
        recovery.progress();
        tracker?.fragment(window.PlayerStats.fragmentStats(data));
        // 分片可能在另一个域名上，记下来供“路由器直连规则”使用
        window.SourceHosts?.learnUrl(data?.frag?.url);
        setPlayerLoading(false);
    });

    // 监听级别加载事件
    hls.on(Hls.Events.LEVEL_LOADED, function () {
        if (currentHls !== hls || switchToken !== episodeSwitchToken) return;
        updateHlsQualityControl();
        // 播放列表到了才知道有没有插播广告段：弹幕时间重新对一下
        if (danmakuState.result) showDanmaku();
        setPlayerLoading(false);
    });

    hls.on(Hls.Events.LEVEL_SWITCHED, function () {
        if (currentHls !== hls || switchToken !== episodeSwitchToken) return;
        updateHlsQualityControl();
    });

    hls.on(Hls.Events.BUFFER_CODECS, function (event, data) {
        if (currentHls !== hls || switchToken !== episodeSwitchToken) return;
        tracker?.codecs(data);
    });
}

function switchEpisodeSource(url) {
    if (!art?.video) {
        initPlayer(url);
        return false;
    }
    const switchToken = ++episodeSwitchToken;
    if (typeof clearInterruptedSeekListener === 'function') clearInterruptedSeekListener();
    const video = art.video;
    const nextType = isM3u8StreamUrl(url) ? 'm3u8' : 'auto';
    const previousSrc = video.currentSrc || video.src || '';

    runProgrammaticPause(() => {
        try {
            if (typeof art.pause === 'function') art.pause();
            else video.pause?.();
        } catch (e) {}
        destroyCurrentHls();
    }, video);
    if (/^blob:/i.test(previousSrc)) {
        try { URL.revokeObjectURL(previousSrc); } catch (e) {}
    }

    const nativeCastSource = video.querySelector?.('source[data-native-cast]');
    if (nativeCastSource) {
        try { nativeCastSource.remove(); } catch (e) {}
    }
    if (art.type !== nextType) {
        art.type = nextType;
    }
    if (art.option) {
        art.option.url = url;
    }
    if (art.notice) {
        art.notice.show = '';
    }
    if (art.loading) {
        art.loading.show = true;
    }

    if (nextType === 'm3u8') {
        try {
            video.removeAttribute?.('src');
            video.load?.();
        } catch (e) {}
        if (switchToken !== episodeSwitchToken) return false;
        loadM3u8IntoVideo(video, url, buildHlsConfig(), switchToken);
    } else {
        if (typeof updateHlsQualityControl === 'function') updateHlsQualityControl();
        try {
            video.removeAttribute?.('src');
            video.src = url;
            if (typeof prepareVideoForNativeCast === 'function') prepareVideoForNativeCast(video, url);
            video.load?.();
        } catch (e) {}
    }
    armLoadingHintTimer();
    return true;
}

// 初始化播放器
function initPlayer(videoUrl) {
    if (!videoUrl) {
        return
    }

    const initSwitchToken = ++episodeSwitchToken;
    if (typeof clearInterruptedSeekListener === 'function') clearInterruptedSeekListener();
    if (typeof stopArrowBoost === 'function') stopArrowBoost();
    initialAutoplayAttempted = Boolean(window.LibreTVCast?.active);
    userPaused = Boolean(window.LibreTVCast?.active);
    ignoreNextPauseEvent = false;
    destroyProgressPreview();
    playbackRestoreApplied = false;
    if (autoplayMutedNoticeCleanup) {
        autoplayMutedNoticeCleanup();
        autoplayMutedNoticeCleanup = null;
    }
    autoplayMutedNoticeShown = false;
    preferredRateApplied = false;
    resetEpisodePlaybackState();
    clearPlaybackTimers();
    destroyCurrentHls();

    // 销毁旧实例
    if (art) {
        episodeDrawer?.destroy();
        nextEpisodeCard?.destroy();
        shortcutHelp?.destroy();
        playbackNotice?.destroy();
        episodeDrawer = null;
        nextEpisodeCard = null;
        shortcutHelp = null;
        playbackNotice = null;
        // 快捷键提示挂在播放器内，销毁前移回页面，避免随旧实例一起被删除
        const hint = document.getElementById('shortcutHint');
        if (hint) document.body.appendChild(hint);
        mobileFullscreenInteraction?.destroy();
        mobileFullscreenInteraction = null;
        if (playerSurfaceCleanup) {
            playerSurfaceCleanup();
            playerSurfaceCleanup = null;
        }
        if (playerControlDensityCleanup) {
            playerControlDensityCleanup();
            playerControlDensityCleanup = null;
        }
        cleanupCastAvailability();
        restoreModalHome();
        runProgrammaticPause(() => {
            art.destroy();
        });
        art = null;
    }

    const hlsConfig = buildHlsConfig();

    // Create new ArtPlayer instance
    art = new Artplayer({
        container: '#player',
        url: videoUrl,
        type: isM3u8StreamUrl(videoUrl) ? 'm3u8' : 'auto',
        title: currentVideoTitle,
        volume: 0.8,
        isLive: false,
        muted: false,
        autoplay: !window.LibreTVCast?.active,
        pip: true,
        autoSize: false,
        autoMini: true,
        screenshot: true,
        setting: true,
        loop: false,
        flip: false,
        playbackRate: true,
        aspectRatio: false,
        fullscreen: true,
        // 桌面端提供“网页全屏”；触屏设备由移动端全屏层接管
        fullscreenWeb: !isMobilePlaybackDevice(),
        subtitleOffset: false,
        miniProgressBar: true,
        mutex: true,
        backdrop: true,
        playsInline: true,
        autoPlayback: false,
        airplay: false,
        hotkey: false,
        gesture: false,
        theme: '#8b5cf6',
        lang: navigator.language.toLowerCase(),
        icons: {
            state: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80" aria-hidden="true"><circle cx="40" cy="40" r="32" fill="#fff" fill-opacity="0.9"/><path d="M36 28.5 54 40 36 51.5z" fill="#0f1622"/></svg>'
        },
        controls: buildVideoControls(),
        moreVideoAttr: {
            crossOrigin: 'anonymous',
            'x-webkit-airplay': 'allow',
        },
        customType: {
            m3u8: function (video, url) {
                loadM3u8IntoVideo(video, url, hlsConfig, initSwitchToken);
            }
        }
    });

    window.QuickPlay?.attach(art.video);
    mobileFullscreenInteraction = window.createMobileFullscreenControls(
        art.template.$player, art,
        { title: () => currentVideoTitle, isFullscreen: isPlayerFullscreenActive,
          isTouchDevice: isMobilePlaybackDevice,
          hasEpisodes: () => currentEpisodes.length > 1,
          onEpisodes: toggleEpisodeDrawer,
          enterNativeFullscreen: () => enterNativeVideoFullscreen(),
          isLongPressActive: () => Boolean(art?.template?.$player?.__longPressActive?.()),
          cancelLongPress: () => art?.template?.$player?.__cancelLongPress?.() }
    );
    setupNativeFullscreenHandoff(art.video);
    setupAppScreenWake(art.video);
    setupWebFullscreenSetting();
    setupWebFullscreenRotation();
    setupPlayerOverlays();
    // 记住用户选择的倍速；新视频加载时浏览器会把倍速重置为 1（此时 readyState 为 0），不能记下来
    art.video.addEventListener('ratechange', () => {
        if (!art) return;
        if (!temporaryRateActive && art.video.readyState >= 1) {
            window.PlayerEnhancements.storeRate(art.video.playbackRate);
        }
        updateRateControl();
    });
    art.video.addEventListener('timeupdate', handlePlaybackProgress);
    let lastProgressSaveAt = 0;
    art.video.addEventListener('play', () => {
        if (!art) return;
        videoHasEnded = false;
        ignoreNextPauseEvent = false;
        userPaused = false;
        initialAutoplayAttempted = true;
    });
    art.video.addEventListener('pause', () => {
        if (!art) return;
        if (programmaticPauseDepth > 0) return;
        if (ignoreNextPauseEvent) {
            ignoreNextPauseEvent = false;
            return;
        }
        if (videoHasEnded) return;
        if (initialAutoplayAttempted || (art.video && art.video.currentTime > 0)) {
            userPaused = true;
        }
    });
    art.video.addEventListener('pause', saveCurrentProgress);
    art.video.addEventListener('timeupdate', () => {
        const now = Date.now();
        if (now - lastProgressSaveAt > 5000) { // 每5秒最多保存一次
            saveCurrentProgress();
            lastProgressSaveAt = now;
        }
    });
    art.video.addEventListener('webkitbeginfullscreen', () => maybeLockLandscapeOrientation());
    art.video.addEventListener('webkitendfullscreen', () => unlockLandscapeOrientation());

    const currentArtInstance = art;
    let playerChromeReady = false;
    const initPlayerChrome = () => {
        if (playerChromeReady || art !== currentArtInstance) return;
        playerChromeReady = true;
        setupPlayerTopActions();
        setupPlayerSurfaceToggle();
        setupPlayerControlDensity();
    };

    setTimeout(() => {
        initPlayerChrome();
        updateHlsQualityControl();
    }, 0);

    // artplayer 没有 'fullscreenWeb:enter', 'fullscreenWeb:exit' 等事件
    // 所以原控制栏隐藏代码并没有起作用
    // 实际起作用的是 artplayer 默认行为，它支持自动隐藏工具栏
    // 但有一个 bug： 在副屏全屏时，鼠标移出副屏后不会自动隐藏工具栏
    // 下面进一并重构和修复：
    let hideTimer;

    // 隐藏控制栏
    function hideControls() {
        if (art && art.controls) {
            art.controls.show = false;
        }
    }

    // 重置计时器，计时器超时时间与 artplayer 保持一致
    function resetHideTimer() {
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
            hideControls();
        }, Artplayer.CONTROL_HIDE_TIME);
    }

    // 处理鼠标离开浏览器窗口
    function handleMouseOut(e) {
        if (e && !e.relatedTarget) {
            resetHideTimer();
        }
    }

    // 全屏状态切换时注册/移除 mouseout 事件，监听鼠标移出屏幕事件
    // 从而对播放器状态栏进行隐藏倒计时
    function handleFullScreen(isFullScreen, isWeb) {
        if (isFullScreen) {
            document.addEventListener('mouseout', handleMouseOut);
            maybeLockLandscapeOrientation();
        } else {
            document.removeEventListener('mouseout', handleMouseOut);
            // 退出全屏时清理计时器
            clearTimeout(hideTimer);
            hideTimer = null;
            unlockLandscapeOrientation();
            restoreModalHome();
        }
        setTimeout(updatePlayerControlDensity, 0);
    }

    art.on('destroy', () => {
        document.removeEventListener('mouseout', handleMouseOut);
        clearTimeout(hideTimer);
        hideTimer = null;
        clearDeferredRecommendationsLoad();
        clearPlaybackTimers();
    });

    // 播放器加载完成后初始隐藏工具栏
    art.on('ready', () => {
        hideControls();
        initPlayerChrome();
        updateHlsQualityControl();
        setupProgressPreview();
    });

    // 全屏 Web 模式处理
    art.on('fullscreenWeb', function (isFullScreen) {
        handleFullScreen(isFullScreen, true);
    });

    // 全屏模式处理
    art.on('fullscreen', function (isFullScreen) {
        handleFullScreen(isFullScreen, false);
    });

    art.on('video:loadedmetadata', function() {
        skipState.ready = true;
        loadDanmakuForCurrentEpisode();
        ignoreNextPauseEvent = false;
        applyPreferredPlaybackRate();
        if (isPlayerFullscreenActive()) maybeLockLandscapeOrientation();
        if (loadingHintTimer) {
            clearTimeout(loadingHintTimer);
            loadingHintTimer = null;
        }
        setPlayerLoading(false);
        videoHasEnded = false; // 视频加载时重置结束标志
        restorePlaybackPosition();

        // 设置进度条预览监听（顶部按钮/画面点击/控制栏密度仅在播放器实例初始化时绑定一次）
        setupProgressPreview();
        if (!initialAutoplayAttempted && !userPaused) {
            initialAutoplayAttempted = true;
            tryStartPlayback();
        }

        // 视频加载成功后，在稍微延迟后将其添加到观看历史
        if (saveHistoryTimer) clearTimeout(saveHistoryTimer);
        saveHistoryTimer = setTimeout(() => {
            saveHistoryTimer = null;
            saveToHistory();
        }, 3000);

        // 启动定期保存播放进度
        startProgressSaveInterval();
    })

    art.on('video:canplay', function() {
        restorePlaybackPosition();
        if (!initialAutoplayAttempted && !userPaused) {
            initialAutoplayAttempted = true;
            tryStartPlayback();
        }
    });

    // 错误处理
    art.on('video:error', function (error) {
        // 隐藏加载指示器
        setPlayerLoading(false);

        // 已经播放了一段才出错（多见于原生 HLS / MP4）：不遮挡画面，提示重试或换源
        if (art?.video?.currentTime > 1) {
            showPlaybackInterrupted();
            return;
        }
        showError(classifyPlaybackError(error, { url: currentVideoUrl }));
    });

    // 添加移动端长按三倍速播放功能
    setupLongPressSpeedControl();

    // 视频播放结束事件
    art.on('video:ended', function () {
        videoHasEnded = true;
        if (saveHistoryTimer) {
            clearTimeout(saveHistoryTimer);
            saveHistoryTimer = null;
        }

        clearVideoProgress();
        resetCurrentHistoryProgress();
        // 自然播完后移除地址栏里的 ?position=，避免刷新重新跳回旧进度
        try {
            const currentUrl = new URL(window.location.href);
            if (currentUrl.searchParams.has('position')) {
                currentUrl.searchParams.delete('position');
                window.history?.replaceState?.({}, '', currentUrl.toString());
            }
        } catch {}

        // 如果自动播放下一集开启，且确实有下一集（用户在倒计时卡片上点了“取消”则不自动连播）
        if (autoplayEnabled && !nextEpisodeCard?.dismissed && currentEpisodeIndex < currentEpisodes.length - 1) {
            // 短暂延迟以确保所有事件处理完成
            if (playNextTimer) clearTimeout(playNextTimer);
            playNextTimer = setTimeout(() => {
                playNextTimer = null;
                playNextEpisode();
                videoHasEnded = false; // 重置标志
            }, 300);
        } else {
            art.fullscreen = false;
            if (art.fullscreenWeb) art.fullscreenWeb = false;
        }
    });

    armLoadingHintTimer();
}

// 自定义M3U8 Loader用于过滤广告（不直接修改调用方 callbacks 对象）
function wrapHlsManifestLoad(baseLoad, context, config, callbacks, trackStats) {
    if (callbacks && (context?.type === 'manifest' || context?.type === 'level') && typeof callbacks.onSuccess === 'function') {
        const originalOnSuccess = callbacks.onSuccess;
        const wrappedCallbacks = {
            ...callbacks,
            onSuccess(response, stats, ctx, networkDetails) {
                if (response && typeof response.data === 'string') {
                    response.data = trackStats
                        ? filterAdsFromM3U8(response.data, response.url || context.url)
                        : filterAdsFromM3U8(response.data, response.url || context.url, false);
                }
                return originalOnSuccess(response, stats, ctx, networkDetails);
            }
        };
        return baseLoad(context, config, wrappedCallbacks);
    }
    return baseLoad(context, config, callbacks);
}

const BaseHlsJsLoader = (typeof Hls !== 'undefined' && Hls.DefaultConfig && Hls.DefaultConfig.loader)
    ? Hls.DefaultConfig.loader
    : class {};

class CustomHlsJsLoader extends BaseHlsJsLoader {
    constructor(config) {
        super(config);
        const baseLoad = this.load.bind(this);
        this.load = function (context, loadConfig, callbacks) {
            return wrapHlsManifestLoad(baseLoad, context, loadConfig, callbacks, true);
        };
    }
}

function createPreviewHlsLoader() {
    if (typeof Hls === 'undefined' || !Hls.DefaultConfig?.loader) return undefined;
    return class PreviewHlsJsLoader extends BaseHlsJsLoader {
        constructor(config) {
            super(config);
            const baseLoad = this.load.bind(this);
            this.load = function (context, loadConfig, callbacks) {
                return wrapHlsManifestLoad(baseLoad, context, loadConfig, callbacks, false);
            };
        }
    };
}

// 去掉插在正片里的广告分片；识别不出广告时原样返回（保留分段标记，避免时间轴错乱）
function filterAdsFromM3U8(m3u8Content, playlistUrl = '', trackStats = true) {
    if (!m3u8Content) return '';
    const result = window.HlsAdFilter?.filterPlaylist(m3u8Content, playlistUrl);
    if (!result) return m3u8Content;
    if (result.removedSegments > 0) {
        console.info(`已过滤 ${result.removedSegments} 个广告分片（约 ${Math.round(result.removedSeconds)} 秒）`);
    }
    // 只记媒体播放列表的结果（主列表没有分片，不能覆盖掉真实的过滤数）；预览实例不污染主播放器统计
    if (trackStats && /#EXTINF/.test(m3u8Content)) statsTracker?.ads(result);
    return result.content;
}


// 播放中途的致命错误：403 立即提示中断，404 限 1 次重试，其余网络/媒体错误按退避恢复
function recoverMidPlayback(hls, recovery, data) {
    if (hls !== currentHls) return;
    const statusCode = Number(data?.response?.code || 0);
    clearTimeout(playbackRecoveryTimer);
    if (statusCode === 403) {
        console.warn('播放中途遇到 403，停止重试:', data.details);
        showPlaybackInterrupted();
        return;
    }
    if (statusCode === 404) {
        recovery._notFoundRetries = (recovery._notFoundRetries || 0) + 1;
        if (recovery._notFoundRetries > 1) {
            console.warn('播放中途 404 重试已达上限:', data.details);
            showPlaybackInterrupted();
            return;
        }
        console.warn('播放中途遇到 404，尝试单次重试:', data.details);
        playbackRecoveryTimer = setTimeout(() => {
            if (currentHls === hls) hls.startLoad();
        }, 1000);
        return;
    }
    const step = recovery.next(data.type);
    console.warn('播放中途出错，尝试恢复:', data.type, data.details, step.action);
    if (step.action === 'startLoad') {
        playbackRecoveryTimer = setTimeout(() => {
            if (currentHls === hls) hls.startLoad();
        }, step.delay);
    } else if (step.action === 'recoverMedia') {
        hls.recoverMediaError();
    } else if (step.action === 'swapAudioCodec') {
        hls.swapAudioCodec();
        hls.recoverMediaError();
    } else {
        showPlaybackInterrupted();
    }
}

function showPlaybackInterrupted() {
    setPlayerLoading(false);
    playbackNotice?.show(navigator.onLine === false
        ? '网络已断开，恢复后会自动重试'
        : '当前来源加载中断，可重试或切换资源');
}

function clearInterruptedSeekListener() {
    if (interruptedSeekCleanup) {
        const cleanup = interruptedSeekCleanup;
        interruptedSeekCleanup = null;
        cleanup();
    }
}

function retryInterruptedPlayback() {
    playbackNotice?.hide();
    if (!art) return;
    clearTimeout(playbackRecoveryTimer);
    clearInterruptedSeekListener();
    if (currentHls) {
        if (playbackRecovery) playbackRecovery._notFoundRetries = 0;
        playbackRecovery?.reset();
        currentHls.startLoad();
    } else if (art.video && currentVideoUrl) {
        // MP4 / 原生播放：同一地址再 switchQuality 会被播放器忽略，直接重新加载并回到原位置
        const video = art.video;
        const position = Number(video.currentTime || 0);
        const retryToken = episodeSwitchToken;
        const retryUrl = currentVideoUrl;
        const onLoadedMetadata = () => {
            clearInterruptedSeekListener();
            if (retryToken !== episodeSwitchToken || currentVideoUrl !== retryUrl || art?.video !== video) return;
            const target = clampPlaybackPosition(position, video.duration);
            if (target > 0) video.currentTime = target;
        };
        interruptedSeekCleanup = () => {
            video.removeEventListener?.('loadedmetadata', onLoadedMetadata);
        };
        video.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });
        video.load();
    }
    if (art.video?.paused) tryStartPlayback();
}

window.addEventListener('online', () => {
    if (playbackNotice?.visible) retryInterruptedPlayback();
});

// 显示错误
function showError(message) {
    if (window.QuickPlay?.onError()) return;
    // 在视频已经播放的情况下不显示错误
    if (art && art.video && art.video.currentTime > 1) {
        return;
    }
    const normalized = typeof message === 'object'
        ? message
        : classifyPlaybackError({ message: String(message || '') }, { url: currentVideoUrl });
    setPlayerLoading(false);
    const errorEl = document.getElementById('error');
    if (errorEl) errorEl.style.display = 'flex';
    const errorMsgEl = document.getElementById('error-message');
    if (errorMsgEl) errorMsgEl.textContent = normalized.title || '视频播放失败';
    const errorSubEl = document.getElementById('error-message-sub');
    if (errorSubEl) errorSubEl.textContent = normalized.message || '请尝试其他视频源或稍后重试';
    const errorActionsEl = document.getElementById('error-actions');
    if (errorActionsEl) {
        errorActionsEl.innerHTML = `
            <button type="button" class="error-action-primary" onclick="showResourceSwitchModal()">${escapeHtmlAttr(normalized.actionLabel || '一键切换资源')}</button>
            <button type="button" class="error-action-secondary" onclick="window.location.reload()">重试</button>
        `;
        const primaryBtn = errorActionsEl.querySelector?.('.error-action-primary');
        if (primaryBtn && typeof primaryBtn.focus === 'function') {
            try {
                primaryBtn.focus({ preventScroll: true });
            } catch {
                primaryBtn.focus();
            }
        }
    }
}

function showResourceSwitchModal() {
    return showSwitchResourceModal();
}

function rememberModalHome(modal) {
    if (!modal || modalHome.parent) return;
    modalHome.parent = modal.parentNode;
    modalHome.nextSibling = modal.nextSibling;
}

function moveModalToFullscreenHost(modal = document.getElementById('modal')) {
    if (!modal) return;
    rememberModalHome(modal);

    const fullscreenHost = getPlayerFullscreenHost();
    if (fullscreenHost && modal.parentNode !== fullscreenHost) {
        fullscreenHost.appendChild(modal);
        modal.classList.add('player-fullscreen-modal');
        return;
    }

    if (!fullscreenHost) {
        restoreModalHome(modal);
    }
}

function restoreModalHome(modal = document.getElementById('modal')) {
    if (!modal || !modalHome.parent) return;

    if (modal.parentNode !== modalHome.parent) {
        modalHome.parent.insertBefore(modal, modalHome.nextSibling);
    }

    modal.classList.remove('player-fullscreen-modal');
    modalHome.parent = null;
    modalHome.nextSibling = null;
}

function closeModal() {
    window.QuickPlay?.cancelChoice();
    window.cancelResourceSwitchSpeedChecks?.();
    const modal = document.getElementById('modal');
    if (modal) {
        modal.classList.add('hidden');
    }
    const modalContent = document.getElementById('modalContent');
    if (modalContent) {
        modalContent.innerHTML = '';
    }
    restoreModalHome(modal);
}

// 更新集数信息
// 集数信息只在信息栏显示一次（带集名）；上一集/下一集之间只显示有意义的集名，避免重复
function currentEpisodeCounterText() {
    if (currentEpisodes.length <= 1) return '正片';
    const label = window.PlayerEnhancements.episodeLabel(currentEpisodeIndex, currentEpisodeNames[currentEpisodeIndex]);
    return `第 ${currentEpisodeIndex + 1} / ${currentEpisodes.length} 集${label.title ? ' · ' + label.title : ''}`;
}

function updateEpisodeInfo() {
    const counter = document.querySelector('.resource-info-bar-videos');
    if (counter) counter.textContent = currentEpisodeCounterText();
    const label = window.PlayerEnhancements.episodeLabel(currentEpisodeIndex, currentEpisodeNames[currentEpisodeIndex]);
    const navInfo = document.getElementById('episodeInfo');
    if (navInfo) navInfo.textContent = currentEpisodes.length > 0 ? label.title : '无集数信息';
}

// 更新按钮状态
function updateButtonStates() {
    const prevButton = document.getElementById('prevButton');
    const nextButton = document.getElementById('nextButton');

    // 处理上一集按钮
    if (currentEpisodeIndex > 0) {
        prevButton.classList.remove('bg-gray-700', 'cursor-not-allowed');
        prevButton.classList.add('bg-[#222]', 'hover:bg-[#333]');
        prevButton.removeAttribute('disabled');
    } else {
        prevButton.classList.add('bg-gray-700', 'cursor-not-allowed');
        prevButton.classList.remove('bg-[#222]', 'hover:bg-[#333]');
        prevButton.setAttribute('disabled', '');
    }

    // 处理下一集按钮
    if (currentEpisodeIndex < currentEpisodes.length - 1) {
        nextButton.classList.remove('bg-gray-700', 'cursor-not-allowed');
        nextButton.classList.add('bg-[#222]', 'hover:bg-[#333]');
        nextButton.removeAttribute('disabled');
    } else {
        nextButton.classList.add('bg-gray-700', 'cursor-not-allowed');
        nextButton.classList.remove('bg-[#222]', 'hover:bg-[#333]');
        nextButton.setAttribute('disabled', '');
    }
}

// 渲染集数按钮
function renderEpisodes() {
    const episodesList = document.getElementById('episodesList');
    if (!episodesList) return;

    if (!currentEpisodes || currentEpisodes.length === 0) {
        episodesList.innerHTML = '<div class="col-span-full text-center text-gray-400 py-8">没有可用的集数</div>';
        return;
    }

    const episodes = episodesReversed ? [...currentEpisodes].reverse() : currentEpisodes;
    let html = '';

    episodes.forEach((episode, index) => {
        // 根据倒序状态计算真实的剧集索引
        const realIndex = episodesReversed ? currentEpisodes.length - 1 - index : index;
        const isActive = realIndex === currentEpisodeIndex;
        // 综艺等按日期/标题命名的集数显示名称，纯数字集名只显示序号
        const label = window.PlayerEnhancements.episodeLabel(realIndex, currentEpisodeNames[realIndex]);
        const titleText = escapeHtmlAttr(label.title || `第 ${label.number} 集`);

        html += `
            <button id="episode-${realIndex}" 
                    onclick="playEpisode(${realIndex})" title="${titleText}"
                    class="px-4 py-2 ${isActive ? 'episode-active' : '!bg-[#222] hover:!bg-[#333] hover:!shadow-none'} !border ${isActive ? '!border-blue-500' : '!border-[#333]'} rounded-lg transition-colors text-center episode-btn ${label.title ? 'episode-btn-titled' : ''}">
                ${label.title ? `<span class="episode-btn-number">${label.number}</span><span class="episode-btn-title">${escapeHtmlAttr(label.title)}</span>` : label.number}
            </button>
        `;
    });

    episodesList.innerHTML = html;
    episodesList.classList.toggle('episode-list-titled', html.includes('episode-btn-titled'));
    episodeDrawer?.refresh();
    updateEpisodeControlVisibility();
    updateSideEpisodes();
}

// 播放指定集数
function playEpisode(index) {
    window.QuickPlay?.stop();
    // 确保index在有效范围内
    if (index < 0 || index >= currentEpisodes.length) {
        return;
    }

    // 保存当前播放进度（如果正在播放）
    if (art && art.video && !art.video.paused && !videoHasEnded) {
        saveCurrentProgress();
    }

    // 清除进度保存计时器
    if (progressSaveInterval) {
        clearInterval(progressSaveInterval);
        progressSaveInterval = null;
    }

    // 首先隐藏之前可能显示的错误
    const errorEl = document.getElementById('error');
    if (errorEl?.style) errorEl.style.display = 'none';
    // 显示加载指示器
    setPlayerLoading(true, '正在加载视频...');

    // 准备切换剧集的URL
    const url = currentEpisodes[index];

    // 更新当前剧集索引
    currentEpisodeIndex = index;
    currentVideoUrl = url;
    videoHasEnded = false; // 重置视频结束标志
    playbackRestoreApplied = false;
    preferredRateApplied = false;
    initialAutoplayAttempted = false;
    userPaused = false;
    if (autoplayMutedNoticeCleanup) {
        autoplayMutedNoticeCleanup();
        autoplayMutedNoticeCleanup = null;
    }
    autoplayMutedNoticeShown = false;
    nextEpisodeCard?.reset();
    playbackNotice?.hide();
    resetDanmakuState();
    resetEpisodePlaybackState();
    clearPlaybackTimers();
    if (typeof stopArrowBoost === 'function') stopArrowBoost();
    if (typeof closeDownloadMenu === 'function') closeDownloadMenu();
    destroyProgressPreview();

    // 更新URL参数（不刷新页面）
    const currentUrl = new URL(window.location.href);
    currentUrl.searchParams.set('index', index);
    currentUrl.searchParams.set('url', url);
    currentUrl.searchParams.delete('position');
    currentUrl.searchParams.set('episodeName', currentEpisodeNames[index] || '');
    window.history.replaceState({}, '', currentUrl.toString());

    const castingActive = Boolean(window.LibreTVCast?.active);
    if (castingActive) {
        userPaused = true;
        initialAutoplayAttempted = true;
    }
    if (art?.option) {
        art.option.autoplay = !castingActive;
    }
    if (art?.video) {
        art.video.autoplay = !castingActive;
        if (castingActive) art.video.removeAttribute?.('autoplay');
    }
    if (isWebkit || !art) {
        initPlayer(url);
    } else {
        switchEpisodeSource(url);
    }
    // 正在投屏时，抑制本地自动起播，避免电视与手机同时出声
    if (castingActive) {
        userPaused = true;
        initialAutoplayAttempted = true;
        runProgrammaticPause(() => {
            try {
                if (typeof art?.pause === 'function') art.pause();
                else art?.video?.pause?.();
            } catch (e) {}
        });
    }
    // 正在投屏时，电视跟着播放新的一集
    if (window.LibreTVCast?.active) window.LibreTVCast.follow(appCastSource());
    if (typeof recommendationsLoadTriggered !== 'undefined' && !recommendationsLoadTriggered && typeof scheduleRecommendationsLoad === 'function') {
        scheduleRecommendationsLoad();
    }

    // 更新UI
    updateEpisodeInfo();
    updateButtonStates();
    renderEpisodes();

    // 重置用户点击位置记录

    // 三秒后保存到历史记录
    saveHistoryTimer = setTimeout(() => {
        saveHistoryTimer = null;
        saveToHistory();
    }, 3000);
}

// 播放上一集
function playPreviousEpisode() {
    if (currentEpisodeIndex > 0) {
        playEpisode(currentEpisodeIndex - 1);
    }
}

// 播放下一集
function playNextEpisode() {
    if (currentEpisodeIndex < currentEpisodes.length - 1) {
        playEpisode(currentEpisodeIndex + 1);
    }
}

// 复制播放链接
function copyLinks() {
    // 尝试从URL中获取参数
    const urlParams = new URLSearchParams(window.location.search);
    const linkUrl = urlParams.get('url') || '';
    if (!linkUrl) return;
    const fallbackCopy = () => {
        try {
            if (typeof document !== 'undefined' && typeof document.createElement === 'function' && typeof document.execCommand === 'function' && document.body?.appendChild) {
                const textarea = document.createElement('textarea');
                textarea.value = linkUrl;
                textarea.setAttribute?.('readonly', '');
                if (textarea.style) {
                    textarea.style.position = 'fixed';
                    textarea.style.opacity = '0';
                }
                document.body.appendChild(textarea);
                textarea.select?.();
                const copied = document.execCommand('copy');
                textarea.remove?.();
                if (copied) {
                    showToast('播放链接已复制', 'success');
                    return;
                }
            }
        } catch {}
        if (typeof window !== 'undefined' && typeof window.prompt === 'function') {
            window.prompt('复制下面的播放链接：', linkUrl);
        } else {
            showToast('复制失败，请检查浏览器权限', 'error');
        }
    };
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(linkUrl).then(() => {
            showToast('播放链接已复制', 'success');
        }).catch(() => {
            fallbackCopy();
        });
    } else {
        fallbackCopy();
    }
}

// 切换集数排序
function toggleEpisodeOrder() {
    episodesReversed = !episodesReversed;

    // 保存到localStorage
    localStorage.setItem('episodesReversed', episodesReversed);

    // 重新渲染集数列表
    renderEpisodes();

    // 更新排序按钮
    updateOrderButton();
}

// 更新排序按钮状态
function updateOrderButton() {
    const orderText = document.getElementById('orderText');
    const orderIcon = document.getElementById('orderIcon');

    if (orderText && orderIcon) {
        orderText.textContent = episodesReversed ? '正序排列' : '倒序排列';
        orderIcon.style.transform = episodesReversed ? 'rotate(180deg)' : '';
    }
}

// 在播放器初始化后添加视频到历史记录
function saveToHistory() {
    // 确保 currentEpisodes 非空且有当前视频URL
    if (!currentEpisodes || currentEpisodes.length === 0 || !currentVideoUrl || !art?.video || art.video.currentTime <= 0) {
        return;
    }

    // 尝试从URL中获取参数
    const urlParams = new URLSearchParams(window.location.search);
    const sourceName = urlParams.get('source') || '';
    const sourceCode = urlParams.get('source') || '';
    const id_from_params = urlParams.get('id'); // Get video ID from player URL (passed as 'id')

    // 获取当前播放进度
    let currentPosition = 0;
    let videoDuration = 0;

    if (art && art.video) {
        currentPosition = art.video.currentTime;
        videoDuration = art.video.duration;
    }
    const isCompleted = (typeof videoHasEnded !== 'undefined' && videoHasEnded)
        || (Number.isFinite(videoDuration) && videoDuration > 0 && currentPosition >= videoDuration - 2);
    if (isCompleted) currentPosition = 0;

    // Define a show identifier: Prioritize sourceName_id, fallback to first episode URL or current video URL
    let show_identifier_for_video_info;
    if (sourceName && id_from_params) {
        show_identifier_for_video_info = `${sourceName}_${id_from_params}`;
    } else {
        show_identifier_for_video_info = (currentEpisodes && currentEpisodes.length > 0) ? currentEpisodes[0] : currentVideoUrl;
    }

    // 构建要保存的视频信息对象
    const quickHistoryInfo = window.QuickPlay?.historyInfo() || {};
    const historyUrlParams = new URLSearchParams();
    historyUrlParams.set('url', currentVideoUrl);
    historyUrlParams.set('title', currentVideoTitle);
    historyUrlParams.set('source', sourceName);
    historyUrlParams.set('source_code', sourceCode);
    historyUrlParams.set('id', id_from_params || '');
    historyUrlParams.set('index', String(currentEpisodeIndex));
    historyUrlParams.set('position', String(Math.floor(currentPosition || 0)));
    const historyYear = urlParams.get('year') || quickHistoryInfo.movieYear || '';
    const historyKind = urlParams.get('kind') || quickHistoryInfo.movieKind || '';
    const historyEpisodeName = currentEpisodeNames[currentEpisodeIndex] || urlParams.get('episodeName') || quickHistoryInfo.episodeName || '';
    if (historyYear) historyUrlParams.set('year', String(historyYear));
    if (historyKind) historyUrlParams.set('kind', String(historyKind));
    if (historyEpisodeName) historyUrlParams.set('episodeName', String(historyEpisodeName));

    const videoInfo = {
        title: currentVideoTitle,
        ...quickHistoryInfo,
        directVideoUrl: currentVideoUrl, // Current episode's direct URL
        url: `player.html?${historyUrlParams.toString()}`,
        episodeIndex: currentEpisodeIndex,
        sourceName: sourceName,
        vod_id: id_from_params || '', // Store the ID from params as vod_id in history item
        sourceCode: sourceCode,
        showIdentifier: show_identifier_for_video_info, // Identifier for the show/series
        timestamp: Date.now(),
        playbackPosition: currentPosition,
        duration: videoDuration,
        completed: isCompleted,
        episodeNames: [...currentEpisodeNames],
        episodes: currentEpisodes && currentEpisodes.length > 0 ? [...currentEpisodes] : []
    };
    
    try {
        const history = JSON.parse(localStorage.getItem('viewingHistory') || '[]');

        // 检查是否已经存在相同的系列记录 (基于标题、来源和 showIdentifier)
        const existingIndex = history.findIndex(item => 
            item.title === videoInfo.title && 
            item.sourceName === videoInfo.sourceName && 
            item.showIdentifier === videoInfo.showIdentifier
        );

        if (existingIndex !== -1) {
            // 存在则更新现有记录的当前集数、时间戳、播放进度和URL等
            const existingItem = history[existingIndex];
            Object.assign(existingItem, Object.fromEntries(Object.entries(quickHistoryInfo).filter(([, value]) => value)));
            existingItem.episodeIndex = videoInfo.episodeIndex;
            existingItem.timestamp = videoInfo.timestamp;
            existingItem.sourceName = videoInfo.sourceName; // Should be consistent, but update just in case
            existingItem.sourceCode = videoInfo.sourceCode;
            existingItem.vod_id = videoInfo.vod_id;
            
            // Update URLs to reflect the current episode being watched
            existingItem.episodeNames = videoInfo.episodeNames;
            existingItem.directVideoUrl = videoInfo.directVideoUrl; // Current episode's direct URL
            existingItem.url = videoInfo.url; // Player link for the current episode

            // 更新播放进度信息
            existingItem.playbackPosition = videoInfo.playbackPosition;
            existingItem.duration = videoInfo.duration || existingItem.duration;
            existingItem.completed = isCompleted;
            
            // 更新集数列表（如果新的集数列表与存储的不同，例如集数增加了）
            if (videoInfo.episodes && videoInfo.episodes.length > 0) {
                if (!existingItem.episodes || 
                    !Array.isArray(existingItem.episodes) || 
                    existingItem.episodes.length !== videoInfo.episodes.length || 
                    !videoInfo.episodes.every((ep, i) => ep === existingItem.episodes[i])) { // Basic check for content change
                    existingItem.episodes = [...videoInfo.episodes]; // Deep copy
                }
            }
            
            // 移到最前面
            const updatedItem = history.splice(existingIndex, 1)[0];
            history.unshift(updatedItem);
        } else {
            // 添加新记录到最前面
            history.unshift(videoInfo);
        }

        // 限制历史记录数量为50条
        if (history.length > 50) history.splice(50);

        localStorage.setItem('viewingHistory', JSON.stringify(history));
    } catch (e) {
    }
}

// 显示恢复位置提示
function showPositionRestoreHint(position) {
    if (!position || position < 10) return;

    // 创建提示元素
    const hint = document.createElement('div');
    hint.className = 'position-restore-hint';
    hint.innerHTML = `
        <div class="hint-content">
            已从 ${formatTime(position)} 继续播放
        </div>
    `;

    // 添加到播放器容器
    const playerContainer = art?.template?.$player || document.getElementById('player');
    if (playerContainer) {
        playerContainer.appendChild(hint);
    } else {
        return; // Exit if container not found
    }

    // 显示提示
    setTimeout(() => {
        hint.classList.add('show');

        // 3秒后隐藏
        setTimeout(() => {
            hint.classList.remove('show');
            setTimeout(() => hint.remove(), 300);
        }, 3000);
    }, 100);
}

// 格式化时间为 mm:ss 或 h:mm:ss 格式
function formatTime(seconds) {
    const shared = typeof window !== 'undefined' && window.PlayerEnhancements?.formatMediaTime;
    if (typeof shared === 'function') return shared(seconds, { padMinutes: true });
    if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
    const total = Math.floor(seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total / 60) % 60;
    const remainingSeconds = String(total % 60).padStart(2, '0');
    return hours
        ? `${hours}:${String(minutes).padStart(2, '0')}:${remainingSeconds}`
        : `${String(minutes).padStart(2, '0')}:${remainingSeconds}`;
}

// 开始定期保存播放进度
function startProgressSaveInterval() {
    // 清除可能存在的旧计时器
    if (progressSaveInterval) {
        clearInterval(progressSaveInterval);
    }

    // 每30秒保存一次播放进度
    progressSaveInterval = setInterval(saveCurrentProgress, 30000);
}

const VIDEO_PROGRESS_PREFIX = 'videoProgress_';
const VIDEO_PROGRESS_MAX_ENTRIES = 100;
const VIDEO_PROGRESS_PRUNE_INTERVAL_MS = 60000;
let lastVideoProgressPruneAt = 0;

function pruneVideoProgressStorage(maxEntries = VIDEO_PROGRESS_MAX_ENTRIES) {
    lastVideoProgressPruneAt = Date.now();
    try {
        const entries = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key || !key.startsWith(VIDEO_PROGRESS_PREFIX)) continue;
            let timestamp = 0;
            try {
                const parsed = JSON.parse(localStorage.getItem(key) || 'null');
                timestamp = Number(parsed?.timestamp) || 0;
            } catch {
                timestamp = 0;
            }
            entries.push({ key, timestamp });
        }
        if (entries.length <= maxEntries) return;
        entries.sort((a, b) => b.timestamp - a.timestamp);
        for (const item of entries.slice(maxEntries)) {
            localStorage.removeItem(item.key);
        }
    } catch (e) {
    }
}

function findCurrentHistoryIndex(history) {
    if (!Array.isArray(history)) return -1;
    const params = new URLSearchParams(location.search);
    const source = params.get('source') || '';
    const id = params.get('id') || '';
    const episodes = typeof currentEpisodes !== 'undefined' && Array.isArray(currentEpisodes) ? currentEpisodes : [];
    const fallbackUrl = typeof currentVideoUrl !== 'undefined' ? currentVideoUrl : '';
    const showIdentifier = source && id ? `${source}_${id}` : (episodes.length > 0 ? episodes[0] : fallbackUrl);
    return history.findIndex(item => {
        if (item.title !== currentVideoTitle || item.sourceName !== source) return false;
        const showIdMatch = item.showIdentifier
            ? item.showIdentifier === showIdentifier
            : (source && id ? String(item.vod_id || '') === id : false);
        return showIdMatch && (item.episodeIndex === undefined || item.episodeIndex === currentEpisodeIndex);
    });
}

// 自然播完后同步将历史记录中的播放进度归零并标记已完成
function resetCurrentHistoryProgress() {
    try {
        const historyRaw = localStorage.getItem('viewingHistory');
        if (!historyRaw) return;
        const history = JSON.parse(historyRaw);
        if (!Array.isArray(history)) return;
        const idx = typeof findCurrentHistoryIndex === 'function'
            ? findCurrentHistoryIndex(history)
            : (() => {
                // Fallback for isolated VM tests extracting only this function
                const params = new URLSearchParams(location.search);
                const source = params.get('source') || '';
                const id = params.get('id') || '';
                const showId = source && id ? `${source}_${id}` : ((typeof currentEpisodes !== 'undefined' && currentEpisodes?.[0]) || (typeof currentVideoUrl !== 'undefined' ? currentVideoUrl : ''));
                return history.findIndex(item => item.title === currentVideoTitle && item.sourceName === source
                    && (item.showIdentifier ? item.showIdentifier === showId : Boolean(source && id && String(item.vod_id || '') === id))
                    && (item.episodeIndex === undefined || item.episodeIndex === currentEpisodeIndex));
            })();
        if (idx !== -1) {
            history[idx].playbackPosition = 0;
            history[idx].completed = true;
            history[idx].timestamp = Date.now();
            localStorage.setItem('viewingHistory', JSON.stringify(history));
        }
    } catch (e) {
    }
}

// 保存当前播放进度
function saveCurrentProgress() {
    if (!art || !art.video) return;
    const currentTime = art.video.currentTime;
    const duration = art.video.duration;
    if (!duration || currentTime < 1) return;
    if ((typeof videoHasEnded !== 'undefined' && videoHasEnded) || (Number.isFinite(duration) && duration > 0 && currentTime >= duration - 2)) {
        return;
    }

    // 在localStorage中保存进度
    const progressKey = `${VIDEO_PROGRESS_PREFIX}${getVideoId()}`;
    const now = Date.now();
    const progressData = {
        position: currentTime,
        duration: duration,
        timestamp: now
    };
    try {
        const isNewProgressKey = localStorage.getItem(progressKey) === null;
        localStorage.setItem(progressKey, JSON.stringify(progressData));
        const pruneInterval = typeof VIDEO_PROGRESS_PRUNE_INTERVAL_MS === 'number' ? VIDEO_PROGRESS_PRUNE_INTERVAL_MS : 60000;
        const shouldPrune = isNewProgressKey
            || typeof lastVideoProgressPruneAt === 'undefined'
            || now - lastVideoProgressPruneAt >= pruneInterval;
        if (shouldPrune) {
            if (typeof lastVideoProgressPruneAt !== 'undefined') lastVideoProgressPruneAt = now;
            pruneVideoProgressStorage();
        }
        // --- 新增：同步更新 viewingHistory 中的进度 ---
        try {
            const historyRaw = localStorage.getItem('viewingHistory');
            if (historyRaw) {
                const history = JSON.parse(historyRaw);
                // 进度属于当前来源中的作品与集数，不能更新同名影片或不同直链。
                const idx = typeof findCurrentHistoryIndex === 'function'
                    ? findCurrentHistoryIndex(history)
                    : (() => {
                        // Fallback for isolated VM tests extracting only this function
                        const params = new URLSearchParams(location.search);
                        const source = params.get('source') || '';
                        const id = params.get('id') || '';
                        const showId = source && id ? `${source}_${id}` : ((typeof currentEpisodes !== 'undefined' && currentEpisodes?.[0]) || (typeof currentVideoUrl !== 'undefined' ? currentVideoUrl : ''));
                        return history.findIndex(item => item.title === currentVideoTitle && item.sourceName === source
                            && (item.showIdentifier ? item.showIdentifier === showId : Boolean(source && id && String(item.vod_id || '') === id))
                            && (item.episodeIndex === undefined || item.episodeIndex === currentEpisodeIndex));
                    })();
                if (idx !== -1) {
                    // 只在进度有明显变化时才更新，减少写入
                    if (
                        history[idx].completed ||
                        Math.abs((history[idx].playbackPosition || 0) - currentTime) > 2 ||
                        Math.abs((history[idx].duration || 0) - duration) > 2
                    ) {
                        history[idx].playbackPosition = currentTime;
                        history[idx].duration = duration;
                        history[idx].completed = false;
                        history[idx].timestamp = now;
                        localStorage.setItem('viewingHistory', JSON.stringify(history));
                    }
                }
            }
        } catch (e) {
        }
    } catch (e) {
    }
}

// 设置移动端长按三倍速播放功能
function setupLongPressSpeedControl() {
    if (!art || !art.video) return;

    // 挂在 Artplayer 的播放器节点上：全屏时它会被移到全屏图层，#player 容器收不到触摸事件
    const playerElement = art.template?.$player || document.getElementById('player');
    let longPressTimer = null;
    let originalPlaybackRate = 1.0;
    let isLongPress = false;
    let pressStart = null;

    // 显示快速提示
    function showSpeedHint(speed) {
        showShortcutHint(speed === 3 ? '3 倍速播放中' : `${speed}倍速`, 'right');
    }

    // 禁用右键（复用 isMobilePlaybackDevice，兼容 iPadOS 与 TV）
    playerElement.oncontextmenu = () => !isMobilePlaybackDevice();

    function resetLongPress({ showHint = false, preventEvent = null } = {}) {
        if (longPressTimer) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
        }
        if (isLongPress) {
            art.video.playbackRate = originalPlaybackRate;
            isLongPress = false;
            setTimeout(() => { temporaryRateActive = false; }, 50);
            if (showHint) showSpeedHint(originalPlaybackRate);
            preventEvent?.preventDefault?.();
        }
    }

    playerElement.__longPressActive = () => isLongPress;
    playerElement.__cancelLongPress = () => resetLongPress({ showHint: false });

    // 触摸开始事件
    playerElement.addEventListener('touchstart', function (e) {
        // 全屏下同样支持长按 3 倍速；按在按钮、面板上或多指触摸时不触发
        if (e.touches.length !== 1 || e.target.closest(LONG_PRESS_EXCLUDED_SELECTOR)) return;
        pressStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
        // 检查视频是否正在播放，如果没有播放则不触发长按功能
        if (art.video.paused) {
            return; // 视频暂停时不触发长按功能
        }

        // 保存原始播放速度
        originalPlaybackRate = art.video.playbackRate;

        // 设置长按计时器
        longPressTimer = setTimeout(() => {
            // 再次检查视频是否仍在播放
            if (art.video.paused) {
                clearTimeout(longPressTimer);
                longPressTimer = null;
                return;
            }

            // 长按超过500ms，设置为3倍速（临时倍速，不写入记忆）
            temporaryRateActive = true;
            art.video.playbackRate = 3.0;
            isLongPress = true;
            showSpeedHint(3.0);
        }, 500);
    }, { passive: true });

    // 捕获阶段 + window 监听 touchend/touchcancel：避免全屏滑动 stopPropagation 吞掉事件导致卡在 3.0x
    const onTouchEnd = function (e) {
        resetLongPress({ showHint: true, preventEvent: e });
    };
    const onTouchCancel = function () {
        resetLongPress({ showHint: false });
    };
    playerElement.addEventListener('touchend', onTouchEnd, { passive: false, capture: true });
    playerElement.addEventListener('touchcancel', onTouchCancel, { passive: true, capture: true });
    const hasWindowListeners = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    if (hasWindowListeners) {
        window.addEventListener('touchend', onTouchEnd, { passive: false, capture: true });
        window.addEventListener('touchcancel', onTouchCancel, { passive: true, capture: true });
    }
    if (typeof art.on === 'function') {
        art.on('destroy', () => {
            resetLongPress({ showHint: false });
            playerElement.removeEventListener?.('touchend', onTouchEnd, true);
            playerElement.removeEventListener?.('touchcancel', onTouchCancel, true);
            if (hasWindowListeners && typeof window.removeEventListener === 'function') {
                window.removeEventListener('touchend', onTouchEnd, true);
                window.removeEventListener('touchcancel', onTouchCancel, true);
            }
            delete playerElement.__longPressActive;
            delete playerElement.__cancelLongPress;
        });
    }

    // 触摸移动事件 - 防止在长按时触发页面滚动；手指移动则是滑动手势，取消长按
    playerElement.addEventListener('touchmove', function (e) {
        if (isLongPress) {
            e.preventDefault();
            return;
        }
        if (longPressTimer && pressStart && e.touches[0] &&
            Math.hypot(e.touches[0].clientX - pressStart.x, e.touches[0].clientY - pressStart.y) > 10) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
        }
    }, { passive: false, capture: true });

    // 视频暂停时取消长按状态
    art.video.addEventListener('pause', function () {
        resetLongPress({ showHint: false });
    });
}

// 清除视频进度记录
function clearVideoProgress() {
    const progressKey = `videoProgress_${getVideoId()}`;
    try {
        localStorage.removeItem(progressKey);
    } catch (e) {
    }
}

// 获取视频唯一标识
function getVideoId() {
    // 使用视频标题和集数索引作为唯一标识
    // If currentVideoUrl is available and more unique, prefer it. Otherwise, fallback.
    if (currentVideoUrl) {
        return `${encodeURIComponent(currentVideoUrl)}`;
    }
    return `${encodeURIComponent(currentVideoTitle)}_${currentEpisodeIndex}`;
}

function renderResourceInfoBar() {
    // 获取容器元素
    const container = document.getElementById('resourceInfoBarContainer');
    if (!container) {
        console.error('找不到资源信息卡片容器');
        return;
    }
    
    // 获取当前视频 source_code
    const urlParams = new URLSearchParams(window.location.search);
    const currentSource = urlParams.get('source') || '';

    // 查找当前源名称，从 API_SITES 和 customAPIs 中统一解析
    const resourceName = getSourceDisplayName(currentSource, currentSource);

    container.innerHTML = `
      <div class="resource-info-bar-left flex">
        <span>${escapeHtmlAttr(resourceName)}</span>
        <span class="resource-info-bar-videos">${escapeHtmlAttr(currentEpisodeCounterText())}</span>
      </div>
      <div class="quick-player-actions">
        <button type="button" class="resource-switch-btn" id="switchResourceBtn" onclick="showSwitchResourceModal()">换源</button>
        ${window.LibreTVCast?.isApp && !window.TVMode?.active ? '<button type="button" id="castButton" onclick="openAppCast()">投屏</button>' : ''}
        ${isMobilePlaybackDevice() || window.TVMode?.active || !window.PlayerDownload ? '' : '<button type="button" id="downloadVideoButton" aria-haspopup="menu" aria-expanded="false" onclick="toggleDownloadMenu(this)">下载</button>'}
        ${currentEpisodes.length > 1 ? '<button type="button" id="quickEpisodesButton" aria-expanded="false" onclick="toggleQuickEpisodes()">选集</button>' : ''}
        <button type="button" id="quickSettingsButton" aria-expanded="false" onclick="toggleQuickSettings()">更多</button>
      </div>
    `;
    document.querySelectorAll('.quick-episode-section').forEach(section => { section.hidden = true; });
    document.getElementById('quickMoreActions')?.replaceChildren();
    renderQuickMoreActions();
}

// ---- 投屏（仅安卓 App）：DLNA 投到电视，电视直接拉流播放 ----
function appCastSource() {
    return { url: currentVideoUrl, title: downloadFileName(), position: art?.video?.currentTime || 0 };
}

function openAppCast() {
    window.LibreTVCast?.open(appCastSource(), () => {
        // 电视开始播放后，抑制手机本地自动起播并暂停，避免两边同时出声
        userPaused = true;
        initialAutoplayAttempted = true;
        if (art?.video) {
            art.video.autoplay = false;
            art.video.removeAttribute?.('autoplay');
        }
        if (art?.option) {
            art.option.autoplay = false;
        }
        if (art?.video && !art.video.paused) art.pause();
    });
}

// App 里播放时保持屏幕常亮，暂停或播完后恢复
function setupAppScreenWake(video) {
    if (!window.LibreTVCast?.isApp || !video) return;
    video.addEventListener('play', () => window.LibreTVCast.keepScreenOn(true));
    ['pause', 'ended', 'emptied'].forEach(name => video.addEventListener(name, () => window.LibreTVCast.keepScreenOn(false)));
}

// ---- 下载（仅电脑版）：下载本集为 MP4，或复制视频地址交给下载工具 ----
function downloadFileName() {
    const title = currentVideoTitle || '视频';
    if (currentEpisodes.length <= 1) return title;
    const name = String(currentEpisodeNames[currentEpisodeIndex] || '').trim();
    const number = `第${String(currentEpisodeIndex + 1).padStart(2, '0')}集`;
    return name && !/^第?\s*\d+\s*集?$/.test(name) ? `${title} ${number} ${name}` : `${title} ${number}`;
}

let downloadMenuBindTimer = null;
let downloadMenuPreviousFocus = null;

function closeDownloadMenu({ restoreFocus = false } = {}) {
    if (downloadMenuBindTimer !== null) {
        clearTimeout(downloadMenuBindTimer);
        downloadMenuBindTimer = null;
    }
    document.getElementById('downloadMenu')?.remove();
    document.getElementById('downloadVideoButton')?.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', closeDownloadMenuOnOutsideClick, true);
    document.removeEventListener('keydown', closeDownloadMenuOnKeyDown, true);
    const target = downloadMenuPreviousFocus;
    downloadMenuPreviousFocus = null;
    if (restoreFocus && target && target.isConnected !== false && typeof target.focus === 'function') {
        try { target.focus({ preventScroll: true }); } catch {
            try { target.focus(); } catch {}
        }
    }
}

function closeDownloadMenuOnOutsideClick(event) {
    if (!event.target?.closest?.('#downloadMenu, #downloadVideoButton')) closeDownloadMenu({ restoreFocus: false });
}

function closeDownloadMenuOnKeyDown(event) {
    if (event.key !== 'Escape') return;
    event.preventDefault?.();
    event.stopPropagation?.();
    closeDownloadMenu({ restoreFocus: true });
}

function toggleDownloadMenu(button) {
    if (document.getElementById('downloadMenu')) { closeDownloadMenu({ restoreFocus: true }); return; }
    if (downloadMenuBindTimer !== null) {
        clearTimeout(downloadMenuBindTimer);
        downloadMenuBindTimer = null;
    }
    downloadMenuPreviousFocus = button || document.activeElement || null;
    const menu = document.createElement('div');
    menu.id = 'downloadMenu';
    menu.className = 'download-menu';
    menu.setAttribute('role', 'menu');
    const items = [
        [window.PlayerDownload?.running ? '查看下载进度' : (isM3u8StreamUrl(currentVideoUrl) ? '下载本集（MP4）' : '下载本集'), () => {
            window.PlayerDownload?.start({ url: currentVideoUrl, fileName: downloadFileName(), filterAds: adFilteringEnabled });
        }],
        ['复制视频地址', async () => {
            try {
                await navigator.clipboard.writeText(currentVideoUrl);
                showToast('已复制视频地址，可粘贴到 IDM、N_m3u8DL-RE 等下载工具', 'success');
            } catch {
                window.prompt('复制下面的视频地址：', currentVideoUrl);
            }
        }]
    ];
    for (const [label, action] of items) {
        const item = document.createElement('button');
        item.type = 'button';
        item.setAttribute('role', 'menuitem');
        item.textContent = label;
        item.onclick = () => { closeDownloadMenu({ restoreFocus: false }); action(); };
        menu.appendChild(item);
    }
    const note = document.createElement('p');
    note.textContent = '下载期间请保持本页打开，可以继续观看。';
    menu.appendChild(note);
    button.parentElement.style.position = 'relative';
    button.after(menu);
    // Right-aligned under the button, so it never runs past the card's edge.
    menu.style.left = `${Math.max(0, button.offsetLeft + button.offsetWidth - menu.offsetWidth)}px`;
    button.setAttribute('aria-expanded', 'true');
    const firstItem = menu.querySelector?.('[role="menuitem"]');
    if (firstItem && typeof firstItem.focus === 'function') {
        try { firstItem.focus({ preventScroll: true }); } catch {
            try { firstItem.focus(); } catch {}
        }
    }
    document.addEventListener('keydown', closeDownloadMenuOnKeyDown, true);
    downloadMenuBindTimer = setTimeout(() => {
        downloadMenuBindTimer = null;
        if (document.getElementById('downloadMenu')) {
            document.addEventListener('click', closeDownloadMenuOnOutsideClick, true);
        }
    }, 0);
}

function renderQuickMoreActions() {
    const container = document.getElementById('quickMoreActions');
    if (!container) return;
    for (const [label, action] of [['影片详情', () => QuickPlay.details()], ['播放设置', () => {
        document.getElementById('playbackOptions').hidden = false;
    }], ['从头播放', button => confirmQuickRestart(button)]]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.onclick = () => action(button);
        container.appendChild(button);
    }
}

let pendingRestartTimer = null;
function confirmQuickRestart(button) {
    if (!art?.video || art.video.currentTime < 30 || button.dataset.confirmRestart === 'true') {
        clearTimeout(pendingRestartTimer);
        button.dataset.confirmRestart = '';
        button.textContent = '从头播放';
        QuickPlay.restart();
        return;
    }
    button.dataset.confirmRestart = 'true';
    button.textContent = '再点一次从头播放';
    clearTimeout(pendingRestartTimer);
    pendingRestartTimer = setTimeout(() => { button.dataset.confirmRestart = ''; button.textContent = '从头播放'; }, 4000);
}

function toggleQuickSettings() {
    const section = document.getElementById('quickMoreActions');
    section.hidden = !section.hidden;
    document.getElementById('quickSettingsButton')?.setAttribute('aria-expanded', String(!section.hidden));
}

function toggleQuickEpisodes() {
    QuickPlay.stop();
    const button = document.getElementById('quickEpisodesButton');
    const expanded = button?.getAttribute('aria-expanded') !== 'true';
    button?.setAttribute('aria-expanded', String(expanded));
    document.querySelectorAll('.quick-episode-section').forEach(section => { section.hidden = !expanded; });
    document.getElementById('quickSettingsButton')?.setAttribute('aria-expanded', String(!document.getElementById('quickMoreActions').hidden));
}

window.QuickPlay.useSelection = ({ item, detail, index }) => {
    currentVideoTitle = item?.vod_name || currentVideoTitle || '未知视频';
    currentEpisodes = detail.episodes;
    currentEpisodeNames = detail.episodeNames || [];
    currentEpisodeIndex = index;
    currentVideoUrl = detail.episodes[index];
    document.title = currentVideoTitle + ' - LibreTV播放器';
    const videoTitleEl = document.getElementById('videoTitle');
    if (videoTitleEl) videoTitleEl.textContent = currentVideoTitle;
    const errorEl = document.getElementById('error');
    if (errorEl) errorEl.style.display = 'none';
    initPlayer(currentVideoUrl);
    renderResourceInfoBar();
    updateEpisodeInfo(); renderEpisodes(); updateButtonStates();
    clearDeferredRecommendationsLoad();
    recommendationsLoadTriggered = false;
    if (typeof scheduleRecommendationsLoad === 'function') {
        scheduleRecommendationsLoad({ force: true });
    } else {
        recommendationsLoadTriggered = true;
        void window.PlayerRecommendations?.load(true);
    }
};

let resourceSwitchProbeController = null;
let resourceSwitchDetailCache = new Map();

window.cancelResourceSwitchSpeedChecks = () => {
    resourceSwitchProbeController?.abort();
    resourceSwitchProbeController = null;
};

function selectEpisodeUrlForSpeedProbe(data, options = {}) {
    const episodes = Array.isArray(data?.episodes) ? data.episodes : [];
    const episodeNames = Array.isArray(data?.episodeNames) ? data.episodeNames : [];
    if (!episodes.length) return '';
    if (options.isCurrent && Number.isInteger(options.episodeIndex) && options.episodeIndex >= 0 && options.episodeIndex < episodes.length) {
        if (isDirectPlayableVideoUrl(episodes[options.episodeIndex])) return episodes[options.episodeIndex];
    }
    const targetName = String(options.episodeName || '').trim();
    if (targetName && typeof window.QuickPlay?.logic?.episodeKey === 'function') {
        const key = window.QuickPlay.logic.episodeKey(targetName);
        if (key) {
            const matchedIndex = episodeNames.findIndex(name => window.QuickPlay.logic.episodeKey(name) === key);
            if (matchedIndex >= 0 && isDirectPlayableVideoUrl(episodes[matchedIndex])) {
                return episodes[matchedIndex];
            }
        }
    }
    if (episodes.length === 1 && isDirectPlayableVideoUrl(episodes[0])) {
        return episodes[0];
    }
    if (Number.isInteger(options.episodeIndex) && options.episodeIndex >= 0 && options.episodeIndex < episodes.length) {
        if (isDirectPlayableVideoUrl(episodes[options.episodeIndex])) return episodes[options.episodeIndex];
    }
    return episodes.find(isDirectPlayableVideoUrl) || '';
}

// 测量一个来源当前集可播放媒体片段的实际传输速率，并缓存 detail 供切源复用。
async function testVideoSourceSpeed(sourceKey, vodId, signal, options = {}) {
    try {
        // 构建API参数
        const apiParams = getDetailApiParamsForSource(sourceKey);
        if (!apiParams) {
            return { kbps: -1, error: 'API配置无效' };
        }

        let data;
        if (typeof window.fetchVodDetail === 'function') {
            try {
                data = await window.fetchVodDetail(sourceKey, vodId, { signal, timeoutMs: 8000, cacheBust: true });
            } catch (error) {
                if (error?.status === 401) {
                    return { kbps: -1, error: '需要登录验证' };
                }
                if (error?.status === 504 || error?.name === 'AbortError' || error?.message === '请求超时') {
                    return { kbps: -1, error: '测速超时，可试播' };
                }
                return { kbps: -1, error: '获取失败' };
            }
        } else {
            // 添加时间戳防止缓存
            const timestamp = new Date().getTime();
            const cacheBuster = `&_t=${timestamp}`;

            // 获取视频详情
            const detailGuard = window.SourceUtils.linkSignals(signal, 8000);
            try {
                const detailUrl = `/api/detail?id=${encodeURIComponent(vodId)}${apiParams}${cacheBuster}`;
                const response = await fetch(detailUrl, {
                    method: 'GET',
                    cache: 'no-cache',
                    signal: detailGuard.signal
                });

                if (response.status === 401) {
                    if (isSameOriginAuthUrl(response.url || detailUrl)) window.handleAuthExpired?.();
                    return { kbps: -1, error: '需要登录验证' };
                }
                if (!response.ok) {
                    return { kbps: -1, error: '获取失败' };
                }

                data = await response.json();
            } finally {
                detailGuard.dispose();
            }
        }
        
        if (!data?.episodes || data.episodes.length === 0) {
            return { kbps: -1, error: '无播放源' };
        }
        const detailCache = options?.detailCache || resourceSwitchDetailCache;
        if (detailCache instanceof Map) {
            detailCache.set(`${sourceKey}:${vodId}`, data);
        }
        
        const targetEpisodeUrl = selectEpisodeUrlForSpeedProbe(data, options);
        if (!targetEpisodeUrl) {
            return { kbps: -1, error: '链接无效' };
        }
        const probeOptions = options.isCurrent ? { signal, quick: true } : { signal };
        const sample = await window.SourceSpeed.probeEpisodeUrl(targetEpisodeUrl, probeOptions);
        if (sample?.kbps === -1) {
            return { ...sample, episodes: data.episodes.length, error: sample.error || '接口不支持探测' };
        }
        return { ...sample, episodes: data.episodes.length, error: null };
    } catch (error) {
        const msg = String(error?.message || '');
        const label = error.name === 'AbortError' || /timeout|超时/i.test(msg)
            ? '测速超时，可试播'
            : /not supported|unsupported|range|cors/i.test(msg)
                ? '接口不支持探测'
                : '未能测速，可试播';
        return { kbps: -1, error: label };
    }
}

// 格式化速度显示
function formatSpeedDisplay(speedResult) {
    if (!speedResult) {
        return '<span class="speed-indicator pending">测速中…</span>';
    }
    if (speedResult.kbps === -1) {
        return `<span class="speed-indicator pending">${escapeHtmlAttr(speedResult.error)}</span>`;
    }
    const { label, title } = window.SourceSpeed.describeResult(speedResult);
    const tone = { smooth: 'good', ok: 'medium', slow: 'poor' }[speedResult.verdict] || 'good';
    const latency = Number.isFinite(speedResult.latencyMs) ? ` · 延迟 ${Math.round(speedResult.latencyMs)} ms` : '';
    return `<span class="speed-indicator ${tone}" title="${escapeHtmlAttr(title)}">${escapeHtmlAttr(label + latency)}</span>`;
}

function scoreResourceSpeedForSort(measured) {
    if (!measured) return { state: 'pending', score: -1 };
    if (measured.kbps === -1 || !(measured.kbps > 0)) return { state: 'failed', score: -1 };
    const rawScore = typeof window.SourceSpeed?.scoreResult === 'function'
        ? Number(window.SourceSpeed.scoreResult(measured))
        : measured.kbps * 1e3;
    const score = Number.isFinite(rawScore) ? rawScore : -1;
    return score >= 0 ? { state: 'measured', score } : { state: 'failed', score: -1 };
}

function compareResourceSwitchRows(a, b) {
    const aCurrent = a?.dataset?.current === 'true';
    const bCurrent = b?.dataset?.current === 'true';
    if (aCurrent !== bCurrent) return aCurrent ? -1 : 1;

    const stateTier = state => (state === 'measured' ? 2 : state === 'pending' ? 1 : 0);
    const aState = a?.dataset?.speedState || 'pending';
    const bState = b?.dataset?.speedState || 'pending';
    if (aState !== bState) return stateTier(bState) - stateTier(aState);

    const aYearKnown = a?.dataset?.yearKnown === 'false' ? 0 : 1;
    const bYearKnown = b?.dataset?.yearKnown === 'false' ? 0 : 1;
    if (aYearKnown !== bYearKnown) return bYearKnown - aYearKnown;

    const aRank = Number(a?.dataset?.versionRank ?? 3);
    const bRank = Number(b?.dataset?.versionRank ?? 3);
    const aScore = Number(a?.dataset?.speedScore ?? -1);
    const bScore = Number(b?.dataset?.speedScore ?? -1);

    if (aState === 'measured') {
        const aRealCopy = aRank >= 2 ? 1 : 0;
        const bRealCopy = bRank >= 2 ? 1 : 0;
        if (aRealCopy !== bRealCopy) return bRealCopy - aRealCopy;
        const aVerdict = Math.floor(aScore / 1e9);
        const bVerdict = Math.floor(bScore / 1e9);
        if (aVerdict !== bVerdict) return bVerdict - aVerdict;
        if (aRank !== bRank) return bRank - aRank;
        if (aScore !== bScore) return bScore - aScore;
    } else if (aRank !== bRank) {
        return bRank - aRank;
    }

    return Number(a?.dataset?.order ?? 0) - Number(b?.dataset?.order ?? 0);
}

function reorderResourceSwitchRows(list) {
    if (!list || !list.children) return false;
    const rows = Array.from(list.children);
    if (rows.length <= 1) return false;

    const scrollContainer = list.closest?.('#modalContent') || list.parentElement || null;
    const savedScrollTop = scrollContainer && typeof scrollContainer.scrollTop === 'number'
        ? scrollContainer.scrollTop
        : null;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const shouldRestoreFocus = Boolean(activeEl && typeof list.contains === 'function' && list.contains(activeEl));

    const sortedRows = [...rows].sort(compareResourceSwitchRows);
    let changed = false;
    for (let i = 0; i < sortedRows.length; i++) {
        if (list.children[i] !== sortedRows[i]) {
            list.insertBefore(sortedRows[i], list.children[i] || null);
            changed = true;
        }
    }

    if (changed) {
        if (shouldRestoreFocus && document.activeElement !== activeEl && typeof activeEl.focus === 'function') {
            try {
                activeEl.focus({ preventScroll: true });
            } catch {
                activeEl.focus();
            }
        }
        if (scrollContainer && savedScrollTop !== null && scrollContainer.scrollTop !== savedScrollTop) {
            scrollContainer.scrollTop = savedScrollTop;
        }
    }
    return changed;
}

async function showSwitchResourceModal() {
    window.QuickPlay?.stop();
    window.cancelResourceSwitchSpeedChecks();
    const probeController = new AbortController();
    resourceSwitchProbeController = probeController;
    const detailCache = new Map();
    resourceSwitchDetailCache = detailCache;
    const urlParams = new URLSearchParams(window.location.search);
    const currentSourceCode = urlParams.get('source');
    const currentVideoId = urlParams.get('id');
    const currentEpisodeName = window.QuickPlay?.historyInfo?.()?.episodeName || currentEpisodeNames[currentEpisodeIndex] || '';

    const modal = document.getElementById('modal');
    const modalTitle = document.getElementById('modalTitle');
    const modalContent = document.getElementById('modalContent');

    moveModalToFullscreenHost(modal);
    modalTitle.textContent = currentVideoTitle;
    modalContent.innerHTML = '<div style="text-align:center;padding:20px;color:#aaa;grid-column:1/-1;">正在加载资源列表...</div>';
    modal.classList.remove('hidden');

    // 打开弹窗时重读最新源列表，避免设置变更后仍用页面加载时的旧快照，并遵循黄色过滤开关
    const latestSelectedAPIs = readStoredList('selectedAPIs', [...DEFAULT_SELECTED_APIS]);
    const latestCustomAPIs = readStoredList('customAPIs', []);
    const yellowFilterOn = typeof window !== 'undefined' && typeof window.isYellowFilterEnabled === 'function'
        ? window.isYellowFilterEnabled()
        : (typeof localStorage !== 'undefined' ? localStorage.getItem('yellowFilterEnabled') !== 'false' : true);
    const apiSites = (typeof window !== 'undefined' && window.API_SITES)
        ? window.API_SITES
        : (typeof API_SITES !== 'undefined' ? API_SITES : {});
    const resourceOptions = latestSelectedAPIs.map((curr) => {
        if (apiSites[curr]) {
            if (yellowFilterOn && apiSites[curr].adult) return null;
            return { key: curr, name: apiSites[curr].name };
        }
        if (typeof curr === 'string' && curr.startsWith('custom_')) {
            const customIndex = parseInt(curr.slice(7), 10);
            if (Number.isInteger(customIndex) && customIndex >= 0 && latestCustomAPIs[customIndex]) {
                if (yellowFilterOn && latestCustomAPIs[customIndex].isAdult) return null;
                return { key: curr, name: latestCustomAPIs[customIndex].name || '自定义资源' };
            }
            return null;
        }
        return null;
    }).filter(Boolean);

    if (resourceOptions.length === 0) {
        modalContent.innerHTML = '<div style="text-align:center;padding:20px;color:#aaa;grid-column:1/-1;">暂无可切换的数据源，请先到设置中选择数据源。</div>';
        return;
    }

    // Show each matching source as soon as its search returns; sampling is independent.
    modalContent.innerHTML = '<div class="resource-switch-grid" role="list" aria-label="可选播放来源"></div><p class="resource-switch-progress" role="status">正在查找其他来源…</p>';
    const list = modalContent.querySelector('.resource-switch-grid');
    const progress = modalContent.querySelector('.resource-switch-progress');
    const request = {title:currentVideoTitle, year:urlParams.get('year') || '', kind:urlParams.get('kind') || ''};
    const seen = new Set();
    const rowsBySource = new Map();
    const probeQueue = [];
    let running = 0;
    let nextOrder = 0;
    const pump = () => {
        while (running < 3 && probeQueue.length && !probeController.signal.aborted) {
            const {source, result, row} = probeQueue.shift();
            running++;
            const isCurrent = source === currentSourceCode && String(result.vod_id) === String(currentVideoId);
            void testVideoSourceSpeed(source, result.vod_id, probeController.signal, {
                isCurrent,
                episodeIndex: currentEpisodeIndex,
                episodeName: currentEpisodeName,
                detailCache
            }).then(measured => {
                if (probeController.signal.aborted || resourceSwitchProbeController !== probeController) return;
                const badge = row.querySelector('[data-speed-badge]');
                if (badge) badge.innerHTML = formatSpeedDisplay(measured);
                if (measured.episodes) {
                    const countEl = row.querySelector('[data-episode-count]');
                    if (countEl) countEl.textContent = `${measured.episodes}集`;
                }
                const ranked = scoreResourceSpeedForSort(measured);
                row.dataset.speedState = ranked.state;
                row.dataset.speedScore = String(ranked.score);
                reorderResourceSwitchRows(list);
            }).finally(() => { running--; pump(); });
        }
    };
    const updateCurrentRowVersion = (row, result) => {
        if (!row || !result) return;
        const rank = window.LibreExperience?.versionRank(result) ?? 3;
        const version = window.LibreExperience?.versionLabel(result) || '';
        row.dataset.versionRank = String(rank);
        const main = row.querySelector?.('.resource-switch-row-main');
        if (main && version) {
            let tag = main.querySelector?.('.resource-version-tag');
            if (!tag) {
                tag = document.createElement('span');
                const countEl = main.querySelector?.('[data-episode-count]');
                if (countEl && typeof main.insertBefore === 'function') main.insertBefore(tag, countEl);
                else main.appendChild(tag);
            }
            tag.className = `resource-version-tag${rank < 2 ? ' is-low' : ''}`;
            tag.textContent = version;
        }
        reorderResourceSwitchRows(list);
    };
    const addResult = (source, result) => {
        if (seen.has(source) || probeController.signal.aborted) return;
        const isCurrent = source === currentSourceCode && String(result.vod_id) === String(currentVideoId);
        seen.add(source);
        const row = document.createElement('div');
        row.className = 'resource-switch-row';
        row.dataset.current = String(isCurrent);
        row.dataset.order = String(nextOrder++);
        row.dataset.speedState = 'pending';
        row.dataset.speedScore = '-1';
        const rank = window.LibreExperience?.versionRank(result) ?? 3;
        row.dataset.versionRank = String(rank);
        const info = QuickPlay.logic.identity(result);
        const yearUnknown = Boolean(!isCurrent && request.year && !info.year);
        row.dataset.yearKnown = String(!yearUnknown);
        row.setAttribute('role', 'listitem');
        const sourceName = resourceOptions.find(opt => opt.key === source)?.name || getSourceDisplayName(source, '', latestCustomAPIs) || '未知资源';
        const version = window.LibreExperience?.versionLabel(result) || '';
        const versionClass = rank < 2 ? ' is-low' : '';
        const cachedCount = isCurrent && Array.isArray(currentEpisodes) && currentEpisodes.length > 0
            ? `${currentEpisodes.length}集`
            : '集数待确认';
        row.innerHTML = `<div class="resource-switch-row-main"><strong>${escapeHtmlAttr(sourceName)}</strong>
            ${isCurrent ? '<span class="resource-current-label">当前播放</span>' : ''}${yearUnknown ? '<span class="resource-year-unknown">年份未知</span>' : ''}${version ? `<span class="resource-version-tag${versionClass}">${escapeHtmlAttr(version)}</span>` : ''}<small data-episode-count>${cachedCount}</small></div>
            <div class="resource-switch-row-meta"><span data-speed-badge>${formatSpeedDisplay(null)}</span></div>`;
        if (!isCurrent) {
            const button = document.createElement('button');
            button.type = 'button'; button.className = 'resource-switch-choose'; button.textContent = '切换';
            button.onclick = () => switchToResource(source, result.vod_id);
            row.querySelector('.resource-switch-row-meta').appendChild(button);
        }
        if (isCurrent) list.prepend(row); else list.appendChild(row);
        rowsBySource.set(source, row);
        probeQueue.push({source, result, row});
        pump();
    };
    const matchesRequest = item => {
        const info = QuickPlay.logic.identity(item);
        return QuickPlay.logic.matches(item, request)
            && (!request.year || !info.year || info.year === request.year)
            && (!request.kind || !info.kind || info.kind === request.kind);
    };
    const pickBestMatch = batch => {
        const candidates = batch.filter(matchesRequest);
        if (candidates.length <= 1) return candidates[0] || null;
        const yearScore = item => (!request.year || QuickPlay.logic.identity(item).year === request.year ? 1 : 0);
        const rankOf = item => window.LibreExperience?.versionRank(item) ?? 3;
        return [...candidates].sort((a, b) => yearScore(b) - yearScore(a) || rankOf(b) - rankOf(a))[0];
    };
    if (currentSourceCode && currentVideoId) addResult(currentSourceCode, {vod_id:currentVideoId});
    await Promise.allSettled(resourceOptions.map(async opt => {
        const sourceController = new AbortController();
        const onOuterAbort = () => sourceController.abort();
        probeController.signal.addEventListener('abort', onOuterAbort, { once: true });
        let matched = false;
        const handleBatch = batch => {
            if (matched || probeController.signal.aborted || sourceController.signal.aborted) return;
            if (!Array.isArray(batch) || !batch.length) return;
            const isCurrentSource = opt.key === currentSourceCode && Boolean(currentVideoId);
            if (!isCurrentSource && seen.has(opt.key)) return;
            const result = isCurrentSource
                ? batch.find(item => String(item.vod_id) === String(currentVideoId))
                : pickBestMatch(batch);
            if (!result) return;
            matched = true;
            if (isCurrentSource && rowsBySource.has(opt.key)) {
                updateCurrentRowVersion(rowsBySource.get(opt.key), result);
            } else {
                addResult(opt.key, result);
            }
            sourceController.abort();
        };
        try {
            const found = await searchByAPIAndKeyWord(opt.key, currentVideoTitle, {
                onBatch: handleBatch,
                maxPages: 1,
                signal: sourceController.signal
            });
            if (!matched && Array.isArray(found) && found.length) {
                handleBatch(found);
            }
        } finally {
            probeController.signal.removeEventListener('abort', onOuterAbort);
        }
    }));
    if (probeController.signal.aborted) return;
    progress.textContent = seen.size ? `已找到 ${seen.size} 个来源；测速仅供参考` : '未找到可切换资源，请稍后重试或更换片名搜索。';
}

// 切换资源的函数
async function switchToResource(sourceKey, vodId) {
    // 关闭模态框
    closeModal();
    const resumePosition = getCurrentPlaybackPosition();
    if (resumePosition > 1) {
        saveCurrentProgress();
    }
    
    showLoading();
    try {
        // 构建API参数
        const apiParams = getDetailApiParamsForSource(sourceKey);
        if (!apiParams) {
            showToast('自定义API配置无效', 'error');
            hideLoading();
            return;
        }

        const cacheKey = `${sourceKey}:${vodId}`;
        let data = (typeof resourceSwitchDetailCache !== 'undefined' && resourceSwitchDetailCache instanceof Map)
            ? resourceSwitchDetailCache.get(cacheKey)
            : null;
        if (!data) {
            if (typeof window !== 'undefined' && typeof window.fetchVodDetail === 'function') {
                try {
                    data = await window.fetchVodDetail(sourceKey, vodId, { cacheBust: true, timeoutMs: 8000 });
                } catch (error) {
                    if (error?.status === 401) {
                        hideLoading();
                        return;
                    }
                    showToast(error?.status ? `获取播放资源失败（HTTP ${error.status}）` : '切换资源失败，请稍后重试', 'error');
                    hideLoading();
                    return;
                }
            } else {
                // Add a timestamp to prevent caching
                const timestamp = new Date().getTime();
                const cacheBuster = `&_t=${timestamp}`;
                const detailUrl = `/api/detail?id=${encodeURIComponent(vodId)}${apiParams}${cacheBuster}`;
                const response = await fetch(detailUrl);
                if (response.status === 401) {
                    if (isSameOriginAuthUrl(response.url || detailUrl)) window.handleAuthExpired?.();
                    hideLoading();
                    return;
                }
                if (!response.ok) {
                    showToast(`获取播放资源失败（HTTP ${response.status}）`, 'error');
                    hideLoading();
                    return;
                }
                data = await response.json();
            }
        }
        
        if (!data.episodes || data.episodes.length === 0) {
            showToast('未找到播放资源', 'error');
            hideLoading();
            return;
        }

        hideLoading();
        const currentEpisodeCount = (typeof currentEpisodes !== 'undefined' && Array.isArray(currentEpisodes))
            ? currentEpisodes.length
            : 0;
        const targetIndex = await QuickPlay.resolveSwitchIndex(data, { source_code: sourceKey, vod_id: vodId }, { currentEpisodeCount });
        if (targetIndex < 0) return;
        const normalizeEpisodeName = label => QuickPlay.logic.episodeKey(label);
        const targetEpisodeName = data.episodeNames?.[targetIndex] || '';
        const currentEpisodeName = QuickPlay.historyInfo().episodeName || '';
        const sameEpisode = Boolean(targetEpisodeName && currentEpisodeName &&
            normalizeEpisodeName(targetEpisodeName) === normalizeEpisodeName(currentEpisodeName));
        const bothSingleEpisode = currentEpisodeCount === 1 && data.episodes.length === 1;
        localStorage.setItem('currentEpisodeNames', JSON.stringify(data.episodeNames || []));
        window.EpisodeContext?.write({source:sourceKey, id:vodId, episodes:data.episodes, episodeNames:data.episodeNames || []});

        // 获取目标集数的URL
        const targetUrl = data.episodes[targetIndex];
        const resumePositionParam = resumePosition > 1
            ? `&position=${encodeURIComponent(String(Math.floor(resumePosition)))}`
            : '';

        // 构建播放页面URL（使用 URLSearchParams 安全编码所有参数，兼容子路径部署）
        const playerPath = (typeof window !== 'undefined' && typeof window.SourceUtils?.resolveAppPath === 'function')
            ? window.SourceUtils.resolveAppPath('player.html')
            : new URL('player.html', (typeof location !== 'undefined' && location?.href) || 'http://localhost/').pathname;
        const destination = new URL(playerPath, location.origin);
        const searchParams = new URLSearchParams(resumePositionParam);
        searchParams.set('id', String(vodId ?? ''));
        searchParams.set('source', String(sourceKey ?? ''));
        searchParams.set('url', targetUrl);
        searchParams.set('index', String(targetIndex));
        searchParams.set('title', currentVideoTitle);
        const currentParams = new URLSearchParams(location.search);
        for (const key of ['year', 'kind']) if (currentParams.get(key)) searchParams.set(key, currentParams.get(key));
        let inheritedReturnUrl = safeReturnPageUrl(currentParams.get('returnUrl'));
        if (!inheritedReturnUrl) {
            try {
                inheritedReturnUrl = safeReturnPageUrl(localStorage.getItem('lastPageUrl'));
            } catch (e) {
                inheritedReturnUrl = '';
            }
        }
        if (inheritedReturnUrl) searchParams.set('returnUrl', inheritedReturnUrl);
        searchParams.set('episodeName', data.episodeNames?.[targetIndex] || '');
        if (!sameEpisode && !bothSingleEpisode && currentParams.get('kind') !== 'movie') searchParams.delete('position');
        destination.search = searchParams.toString();
        
        // 保存当前状态到localStorage
        try {
            localStorage.setItem('currentVideoTitle', currentVideoTitle || data.videoInfo?.title || '未知视频');
            localStorage.setItem('currentEpisodes', JSON.stringify(data.episodes));
            localStorage.setItem('currentEpisodeIndex', targetIndex);
            localStorage.setItem('currentSourceCode', sourceKey);
            localStorage.setItem('lastPlayTime', Date.now());
        } catch (e) {
            console.error('保存播放状态失败:', e);
        }

        // 跳转到播放页面
        window.location.href = destination.toString();
        
    } catch (error) {
        console.error('切换资源失败:', error);
        showToast('切换资源失败，请稍后重试', 'error');
    } finally {
        hideLoading();
    }
}

function syncFullscreenOrientation() {
    if (isPlayerFullscreenActive()) maybeLockLandscapeOrientation();
    else unlockLandscapeOrientation();
}
document.addEventListener('fullscreenchange', syncFullscreenOrientation);
document.addEventListener('webkitfullscreenchange', syncFullscreenOrientation);
