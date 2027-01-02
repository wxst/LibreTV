// UI相关函数
// 侧栏与弹窗通用工具：统一同步 .show 与 aria-hidden，并避免 DOM 重绘或顶层弹窗触发外部误关
const TOP_DIALOG_IDS = new Set([
    'modal',
    'passwordModal',
    'disclaimerModal',
    'firstRunGuideModal',
    'showImportBoxModal',
    'importUrlModal',
    'tagManageModal',
    'messageBoxModal'
]);

function isElementVisible(el) {
    if (typeof window !== 'undefined' && typeof window.SourceUtils?.isElementVisible === 'function') {
        return window.SourceUtils.isElementVisible(el);
    }
    if (!el || el.hidden) return false;
    const inlineDisplay = el.style?.display;
    if (inlineDisplay === 'none') return false;
    if (inlineDisplay) return true;
    return !el.classList?.contains?.('hidden');
}

function resolveUiAppPath(relPath) {
    if (typeof window !== 'undefined' && typeof window.SourceUtils?.resolveAppPath === 'function') {
        return window.SourceUtils.resolveAppPath(relPath);
    }
    const rel = String(relPath ?? '').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    return rel ? `/${rel}` : '/';
}

function toUiRelPathname(pathname, loc) {
    const raw = String(pathname || '');
    const base = typeof window !== 'undefined' && typeof window.SourceUtils?.getAppBasePath === 'function'
        ? window.SourceUtils.getAppBasePath(loc)
        : '/';
    if (base !== '/' && raw.toLowerCase().startsWith(base.toLowerCase())) {
        return `/${raw.slice(base.length)}`;
    }
    if (base !== '/' && `${raw.toLowerCase()}/` === base.toLowerCase()) {
        return '/';
    }
    return raw;
}

function getClickEventPath(e) {
    if (typeof e?.composedPath === 'function') {
        const path = e.composedPath();
        if (Array.isArray(path) && path.length > 0) return path;
    }
    const path = [];
    let node = e?.target || null;
    while (node) {
        path.push(node);
        node = node.parentNode || null;
    }
    return path;
}

function isTopDialogElement(el) {
    if (!el || typeof el !== 'object') return false;
    if (el.id && TOP_DIALOG_IDS.has(el.id)) return true;
    if (el.classList?.contains?.('first-run-guide')) return true;
    if (typeof el.getAttribute === 'function') {
        if (el.getAttribute('role') === 'dialog' || el.getAttribute('aria-modal') === 'true') return true;
    }
    return false;
}

function hasVisibleTopDialog() {
    for (const id of TOP_DIALOG_IDS) {
        if (isElementVisible(document.getElementById(id))) return true;
    }
    const dialogs = document.querySelectorAll?.('[role="dialog"], [aria-modal="true"], .first-run-guide') || [];
    for (const el of dialogs) {
        if (isElementVisible(el)) return true;
    }
    return false;
}

function isPanelOutsideClickBlocked(e, panel, triggerButton = null) {
    const path = getClickEventPath(e);
    if (path.includes(panel) || (triggerButton && path.includes(triggerButton))) {
        return true;
    }
    if (typeof e?.composedPath !== 'function') {
        if (panel.contains?.(e?.target) || triggerButton?.contains?.(e?.target)) {
            return true;
        }
    }
    return path.some(isTopDialogElement) || hasVisibleTopDialog();
}

function setPanelVisibility(panel, open) {
    if (!panel) return;
    const isOpen = Boolean(open);
    panel.classList?.toggle?.('show', isOpen);
    panel.setAttribute?.('aria-hidden', isOpen ? 'false' : 'true');
    panel.inert = !isOpen;
    if (isOpen) {
        panel.removeAttribute?.('inert');
    } else {
        panel.setAttribute?.('inert', '');
    }
}

function isUiAuthBlocked() {
    if (typeof window !== 'undefined' && typeof window.isUiAuthBlocked === 'function' && window.isUiAuthBlocked !== isUiAuthBlocked) {
        return Boolean(window.isUiAuthBlocked());
    }
    if (typeof window !== 'undefined' && typeof window.isAuthReadyForApp === 'function') {
        return !window.isAuthReadyForApp();
    }
    if (typeof window !== 'undefined' && typeof window.isPasswordRequired === 'function' && window.isPasswordRequired()) {
        return true;
    }
    if (typeof window !== 'undefined' && typeof window.isPasswordProtected === 'function' && typeof window.isPasswordVerified === 'function') {
        return Boolean(window.isPasswordProtected() && !window.isPasswordVerified());
    }
    return false;
}

function resolveHistorySourceName(rawSource) {
    if (typeof window !== 'undefined' && typeof window.SourceUtils?.getSourceName === 'function') {
        return window.SourceUtils.getSourceName(rawSource);
    }
    const key = String(rawSource || '').trim();
    if (!key) return '未知来源';
    const sites = typeof window !== 'undefined' && window.API_SITES
        ? window.API_SITES
        : (typeof API_SITES !== 'undefined' ? API_SITES : null);
    if (sites && sites[key]?.name) return sites[key].name;
    if (key.startsWith('custom_')) {
        const index = key.slice(7);
        const info = typeof window !== 'undefined' && typeof window.getCustomApiInfo === 'function'
            ? window.getCustomApiInfo(index)
            : (typeof getCustomApiInfo === 'function' ? getCustomApiInfo(index) : null);
        if (info?.name) return info.name;
    }
    return key;
}

function closeSettingsPanel() {
    const panel = document.getElementById('settingsPanel');
    setPanelVisibility(panel, false);
    window.closeSettingsPasswordForm?.();
}

function closeHistoryPanel() {
    const panel = document.getElementById('historyPanel');
    setPanelVisibility(panel, false);
}

function openSettingsPanel() {
    const panel = document.getElementById('settingsPanel');
    if (!panel) return;
    setPanelVisibility(panel, true);
    window.renderSettingsPasswordCard?.();
    closeHistoryPanel();
}

function openHistoryPanel() {
    const panel = document.getElementById('historyPanel');
    if (!panel) return;
    setPanelVisibility(panel, true);
    loadViewingHistory();
    closeSettingsPanel();
}

window.openSettingsPanel = openSettingsPanel;
window.closeSettingsPanel = closeSettingsPanel;
window.openHistoryPanel = openHistoryPanel;
window.closeHistoryPanel = closeHistoryPanel;
window.isElementVisible = isElementVisible;
window.isPanelOutsideClickBlocked = isPanelOutsideClickBlocked;

function toggleSettings(e) {
    // 强化的密码保护校验 - 复用 password.js 提供的 requireAuth（保留单文件单测轻量回退）
    const authorized = typeof window.requireAuth === 'function'
        ? window.requireAuth()
        : (() => {
            try {
                if (typeof window.ensurePasswordProtection === 'function') {
                    window.ensurePasswordProtection();
                    return true;
                }
                if (window.isPasswordProtected?.() && !window.isPasswordVerified?.()) {
                    window.showPasswordModal?.();
                    return false;
                }
                return true;
            } catch (error) {
                console.warn('Password protection check failed:', error?.message || error);
                return false;
            }
        })();
    if (!authorized) return;
    // 阻止事件冒泡，防止触发document的点击事件
    e && e.stopPropagation();
    const panel = document.getElementById('settingsPanel');
    if (!panel) return;
    if (panel.classList.contains('show')) {
        closeSettingsPanel();
        return;
    }

    if (window.hasSettingsPassword?.() && !window.isSettingsPasswordVerified?.()) {
        window.showSettingsPasswordModal?.(() => {
            openSettingsPanel();
        });
        return;
    }

    openSettingsPanel();
}

// 改进的Toast显示函数 - 支持去重与限长队列
const toastQueue = [];
const MAX_TOAST_QUEUE = 3;
let isShowingToast = false;
let activeToastMessage = null;

function showToast(message, type = 'error') {
    const text = String(message ?? '');
    // 首先确保toast元素存在
    let toast = document.getElementById('toast');
    let toastMessage = document.getElementById('toastMessage');

    // 如果toast元素不存在，创建它
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'toast';
        toast.setAttribute?.('role', 'status');
        toast.setAttribute?.('aria-live', 'polite');
        toast.className = 'fixed top-4 left-1/2 -translate-x-1/2 px-6 py-3 rounded-lg shadow-lg transform transition-all duration-300 z-50 opacity-0';
        toast.style = 'z-index: 2147483647'
        toastMessage = document.createElement('p');
        toastMessage.id = 'toastMessage';
        toast.appendChild(toastMessage);

        document.body.appendChild(toast);
    }

    // 按文案去重（正在显示或已在队列中则忽略）
    if ((isShowingToast && activeToastMessage === text) || toastQueue.some(item => item.message === text)) {
        return;
    }

    // 超限时丢弃最旧的积压提示，保留最新内容
    while (toastQueue.length >= MAX_TOAST_QUEUE) {
        toastQueue.shift();
    }

    // 将新的toast添加到队列
    toastQueue.push({ message: text, type });

    // 如果当前没有显示中的toast，则开始显示
    if (!isShowingToast) {
        showNextToast();
    }
}

function showNextToast() {
    if (toastQueue.length === 0) {
        isShowingToast = false;
        activeToastMessage = null;
        return;
    }

    isShowingToast = true;
    const { message, type } = toastQueue.shift();
    activeToastMessage = message;

    const toast = document.getElementById('toast');
    const toastMessage = document.getElementById('toastMessage');
    if (!toast || !toastMessage) {
        isShowingToast = false;
        activeToastMessage = null;
        return;
    }

    const bgColors = {
        'error': 'bg-red-500',
        'success': 'bg-green-500',
        'info': 'bg-blue-500',
        'warning': 'bg-yellow-500'
    };

    const bgColor = bgColors[type] || bgColors.error;
    toast.className = `fixed top-4 left-1/2 -translate-x-1/2 px-6 py-3 rounded-lg shadow-lg transform transition-all duration-300 ${bgColor} text-white z-50`;
    toastMessage.textContent = message;

    // 显示提示
    toast.style.opacity = '1';
    toast.style.transform = 'translateX(-50%) translateY(0)';

    // 3秒后自动隐藏
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateX(-50%) translateY(-100%)';

        // 等待动画完成后显示下一个toast
        setTimeout(() => {
            showNextToast();
        }, 300);
    }, 3000);
}

// 添加显示/隐藏 loading 的函数
let loadingTimeoutId = null;

function showLoading(message = '加载中...') {
    // 清除任何现有的超时
    if (loadingTimeoutId) {
        clearTimeout(loadingTimeoutId);
    }

    const loading = document.getElementById('loading');
    const messageEl = loading.querySelector('p');
    messageEl.textContent = message;
    loading.style.display = 'flex';

    // 设置30秒后自动关闭loading，防止无限loading
    loadingTimeoutId = setTimeout(() => {
        hideLoading();
        showToast('操作超时，请稍后重试', 'warning');
    }, 30000);
}

function hideLoading() {
    // 清除超时
    if (loadingTimeoutId) {
        clearTimeout(loadingTimeoutId);
        loadingTimeoutId = null;
    }

    const loading = document.getElementById('loading');
    loading.style.display = 'none';
}

function closeModal() {
    window.cancelMovieSourceSpeedChecks?.();
    window.cancelResourceSwitchSpeedChecks?.();
    document.getElementById('modal').classList.add('hidden');
    // 清除 iframe 内容
    document.getElementById('modalContent').innerHTML = '';
}

// 获取搜索历史的增强版本 - 支持新旧格式
function getSearchHistory() {
    try {
        const data = localStorage.getItem(SEARCH_HISTORY_KEY);
        if (!data) return [];

        const parsed = JSON.parse(data);

        // 检查是否是数组
        if (!Array.isArray(parsed)) return [];

        // 支持旧格式（字符串数组）和新格式（对象数组）
        return parsed.map(item => {
            if (typeof item === 'string') {
                return { text: item, timestamp: 0 };
            }
            return item;
        }).filter(item => item && item.text);
    } catch (e) {
        console.error('获取搜索历史出错:', e);
        return [];
    }
}

// 保存搜索历史的增强版本 - 添加时间戳和最大数量限制，现在缓存2个月
function saveSearchHistory(query) {
    if (!query || !query.trim()) return;

    // 渲染时使用 textContent，不再提前做 HTML 实体转义以免双重转义
    query = query.trim().substring(0, 50);

    let history = getSearchHistory();

    // 获取当前时间
    const now = Date.now();

    // 过滤掉超过2个月的记录（约60天，60*24*60*60*1000 = 5184000000毫秒）
    history = history.filter(item =>
        typeof item === 'object' && item.timestamp && (now - item.timestamp < 5184000000)
    );

    // 删除已存在的相同项
    history = history.filter(item =>
        typeof item === 'object' ? item.text !== query : item !== query
    );

    // 新项添加到开头，包含时间戳
    history.unshift({
        text: query,
        timestamp: now
    });

    // 限制历史记录数量
    if (history.length > MAX_HISTORY_ITEMS) {
        history = history.slice(0, MAX_HISTORY_ITEMS);
    }

    try {
        localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(history));
    } catch (e) {
        console.error('保存搜索历史失败:', e);
        // 如果存储失败（可能是localStorage已满），尝试清理旧数据
        try {
            localStorage.removeItem(SEARCH_HISTORY_KEY);
            localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(history.slice(0, 3)));
        } catch (e2) {
            console.error('再次保存搜索历史失败:', e2);
        }
    }

    renderSearchHistory();
}

// 渲染最近搜索历史的增强版本
function renderSearchHistory() {
    const historyContainer = document.getElementById('recentSearches');
    if (!historyContainer) return;

    const history = getSearchHistory();

    if (history.length === 0) {
        historyContainer.innerHTML = '';
        return;
    }

    // 创建一个包含标题和清除按钮的行
    historyContainer.innerHTML = `
        <div class="lt-recent-head">
            <span>最近搜索</span>
            <button id="clearHistoryBtn" type="button" onclick="clearSearchHistory()" aria-label="清除搜索历史">
                清除
            </button>
        </div>
    `;

    history.forEach(item => {
        const tag = document.createElement('div');
        tag.className = 'search-tag flex items-center gap-1';

        const queryButton = document.createElement('button');
        queryButton.type = 'button';
        queryButton.className = 'search-tag-query';
        queryButton.textContent = item.text;
        if (item.timestamp) {
            const date = new Date(item.timestamp);
            queryButton.title = `搜索于: ${date.toLocaleString()}`;
        }
        queryButton.onclick = function() {
            const input = document.getElementById('searchInput');
            if (input) input.value = item.text;
            setRecentSearchesOpen(false);
            search();
        };
        tag.appendChild(queryButton);

        // 独立的删除按钮（禁止在 <button> 内嵌套交互元素）
        const deleteButton = document.createElement('button');
        deleteButton.type = 'button';
        deleteButton.className = 'search-tag-delete pl-1 text-gray-500 hover:text-red-500 transition-colors';
        deleteButton.setAttribute?.('aria-label', `删除搜索历史 ${item.text}`);
        deleteButton.title = `删除搜索历史 ${item.text}`;
        deleteButton.innerHTML = '<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>';
        deleteButton.onclick = function(e) {
            e.stopPropagation();
            deleteSingleSearchHistory(item.text);
            renderSearchHistory();
            const nextFocus = historyContainer.querySelector?.('.search-tag-query') || document.getElementById('searchInput');
            nextFocus?.focus?.();
        };
        tag.appendChild(deleteButton);

        historyContainer.appendChild(tag);
    });
}

// 最近搜索以下拉面板显示：聚焦搜索框时展开，开始输入、搜索、点外部或按 Esc 时收起
function setRecentSearchesOpen(open) {
    const wrap = document.getElementById('searchArea');
    if (wrap) wrap.classList.toggle('is-recent-open', open);
}

function setupRecentSearchesDropdown() {
    const wrap = document.getElementById('searchArea');
    const input = document.getElementById('searchInput');
    if (!wrap || !input || wrap.dataset.recentReady) return;
    wrap.dataset.recentReady = 'true';
    const open = () => setRecentSearchesOpen(true);
    input.addEventListener('focus', open);
    input.addEventListener('click', open);
    input.addEventListener('input', () => setRecentSearchesOpen(false));
    input.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === 'Escape') setRecentSearchesOpen(false);
    });
    wrap.addEventListener('focusout', event => {
        if (event.relatedTarget) {
            if (!wrap.contains(event.relatedTarget)) setRecentSearchesOpen(false);
            return;
        }
        setTimeout(() => {
            if (!wrap.contains(document.activeElement)) setRecentSearchesOpen(false);
        }, 0);
    });
    wrap.querySelector('.lt-search-submit')?.addEventListener('click', () => setRecentSearchesOpen(false));
    document.addEventListener('pointerdown', event => {
        if (!wrap.contains(event.target)) setRecentSearchesOpen(false);
    });
}
document.addEventListener('DOMContentLoaded', setupRecentSearchesDropdown);

// 删除单条搜索历史记录
function deleteSingleSearchHistory(query) {
    // 当url中包含删除的关键词时，页面刷新后会自动加入历史记录，导致误认为删除功能有bug。此问题无需修复，功能无实际影响。
    try {
        let history = getSearchHistory();
        // 过滤掉要删除的记录
        history = history.filter(item => item.text !== query);
        console.log('更新后的搜索历史:', history);
        localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(history));
    } catch (e) {
        console.error('删除单条搜索历史失败:', e);
        showToast('删除单条搜索历史失败', 'error');
    }
}

// 增加清除搜索历史功能
function clearSearchHistory() {
    // 密码保护校验（包含未配置主密码时的 isPasswordRequired 拦截）
    if (isUiAuthBlocked()) {
        (typeof showPasswordModal === 'function' ? showPasswordModal : window.showPasswordModal)?.();
        return;
    }
    try {
        localStorage.removeItem(SEARCH_HISTORY_KEY);
        renderSearchHistory();
        showToast('搜索历史已清除', 'success');
    } catch (e) {
        console.error('清除搜索历史失败:', e);
        showToast('清除搜索历史失败:', 'error');
    }
}

// 历史面板相关函数
function toggleHistory(e) {
    // 密码保护校验（包含未配置主密码时的 isPasswordRequired 拦截）
    if (isUiAuthBlocked()) {
        (typeof showPasswordModal === 'function' ? showPasswordModal : window.showPasswordModal)?.();
        return;
    }
    if (e) e.stopPropagation();

    const panel = document.getElementById('historyPanel');
    if (!panel) return;
    if (panel.classList.contains('show')) {
        closeHistoryPanel();
    } else {
        openHistoryPanel();
    }
}

// 格式化时间戳为友好的日期时间格式
function formatTimestamp(timestamp) {
    const date = new Date(timestamp);
    const now = new Date();
    const diff = now - date;

    // 小于1小时，显示"X分钟前"
    if (diff < 3600000) {
        const minutes = Math.floor(diff / 60000);
        return minutes <= 0 ? '刚刚' : `${minutes}分钟前`;
    }

    // 小于24小时，显示"X小时前"
    if (diff < 86400000) {
        const hours = Math.floor(diff / 3600000);
        return `${hours}小时前`;
    }

    // 小于7天，显示"X天前"
    if (diff < 604800000) {
        const days = Math.floor(diff / 86400000);
        return `${days}天前`;
    }

    // 其他情况，显示完整日期
    const year = date.getFullYear();
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');
    const hour = date.getHours().toString().padStart(2, '0');
    const minute = date.getMinutes().toString().padStart(2, '0');

    return `${year}-${month}-${day} ${hour}:${minute}`;
}

// 获取观看历史记录
function getViewingHistory() {
    try {
        const data = localStorage.getItem('viewingHistory');
        return data ? JSON.parse(data) : [];
    } catch (e) {
        console.error('获取观看历史失败:', e);
        return [];
    }
}

function renderHomeGuide() {
    const guide = document.getElementById('homeEmptyGuide');
    if (!guide) return;
    const searching = !document.getElementById('resultsArea')?.classList.contains('hidden');
    guide.classList.toggle('hidden', searching || localStorage.getItem('doubanEnabled') === 'true' ||
        Boolean(window.LibreExperience?.unfinishedHistory(getViewingHistory()).length) || Boolean(window.LibreExperience?.watchLater().length));
}
function enableHomeRecommendations() {
    localStorage.setItem('doubanEnabled', 'true');
    const toggle = document.getElementById('doubanToggle');
    if (toggle) toggle.checked = true;
    window.updateDoubanVisibility?.();
    renderHomeGuide();
}
window.renderHomeGuide = renderHomeGuide;
window.enableHomeRecommendations = enableHomeRecommendations;
document.addEventListener('DOMContentLoaded', renderHomeGuide);

function renderWatchLater() {
    const section = document.getElementById('watchLater');
    const list = document.getElementById('watchLaterList');
    if (!section || !list) return;
    if (isUiAuthBlocked()) {
        section.classList.add('hidden');
        list.replaceChildren();
        return;
    }
    if (!window.LibreExperience) return;
    const entries = LibreExperience.watchLater();
    const searching = !document.getElementById('resultsArea')?.classList.contains('hidden');
    section.classList.toggle('hidden', !entries.length || searching);
    list.replaceChildren();
    renderHomeGuide();
    for (const item of entries.slice(0, 8)) {
        const card = document.createElement('div');
        card.className = 'continue-card watch-later-card';
        const play = document.createElement('button');
        play.type = 'button';
        play.textContent = `${item.title} · ${item.year || '年份未知'} · 播放`;
        play.onclick = () => QuickPlay.open(item);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = '移除';
        remove.setAttribute('aria-label', `从稍后看移除${item.title}`);
        remove.onclick = () => { LibreExperience.removeWatchLater(item); renderWatchLater(); };
        card.append(play, remove);
        list.appendChild(card);
    }
}
window.renderWatchLater = renderWatchLater;
document.addEventListener('DOMContentLoaded', renderWatchLater);
window.addEventListener('storage', event => { if (event.key === null || event.key === 'watchLaterV1') renderWatchLater(); });

function renderContinueWatching(records = getViewingHistory()) {
    const section = document.getElementById('continueWatching');
    const list = document.getElementById('continueWatchingList');
    if (!section || !list) return;
    if (isUiAuthBlocked()) {
        section.classList.add('hidden');
        list.replaceChildren();
        return;
    }
    if (!window.LibreExperience) return;
    const entries = LibreExperience.unfinishedHistory(records).slice(0, 5);
    const searching = !document.getElementById('resultsArea')?.classList.contains('hidden');
    section.classList.toggle('hidden', !entries.length || searching);
    list.replaceChildren();
    renderHomeGuide();
    for (const item of entries) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'continue-card';
        const title = document.createElement('strong');
        title.textContent = item.title;
        const details = document.createElement('span');
        const episode = item.episodeName || (item.episodes?.length > 1 || Number(item.episodeIndex) > 0 ? `第 ${Number(item.episodeIndex || 0) + 1} 集` : '正片');
        const percent = item.duration > 0 ? ` · 已看 ${Math.min(99, Math.round(item.playbackPosition / item.duration * 100))}%` : '';
        details.textContent = `${episode}${percent} · 继续播放`;
        card.append(title, details);
        if (item.duration > 0) {
            const progress = document.createElement('div');
            progress.className = 'continue-progress';
            const fill = document.createElement('span');
            fill.style.width = `${Math.min(100, Math.max(0, item.playbackPosition / item.duration * 100))}%`;
            progress.appendChild(fill);
            card.appendChild(progress);
        }
        card.onclick = () => QuickPlay.open({title:item.title, year:item.movieYear || '', kind:item.movieKind || '', id:item.vod_id, source:item.sourceName});
        list.appendChild(card);
    }
}
window.renderContinueWatching = renderContinueWatching;
document.addEventListener('DOMContentLoaded', () => renderContinueWatching());
window.addEventListener('storage', event => { if (event.key === null || event.key === 'viewingHistory') renderContinueWatching(); });

// 加载观看历史并渲染
function loadViewingHistory() {
    const historyList = document.getElementById('historyList');
    if (!historyList) return;

    const history = getViewingHistory();
    renderContinueWatching(history);

    if (history.length === 0) {
        historyList.innerHTML = `<div class="text-center text-gray-500 py-8">暂无观看记录</div>`;
        return;
    }

    // 渲染历史记录
    historyList.innerHTML = history.map(item => {
        // 防止XSS（兼容缺失标题或来源的历史记录）
        const safeTitle = escapeHtmlAttr(item.title ?? '');

        const safeSource = escapeHtmlAttr(resolveHistorySourceName(item.sourceName || item.sourceCode));

        const episodeNumber = Number(item.episodeIndex);
        const episodeText = Number.isInteger(episodeNumber) && episodeNumber >= 0 ?
            `第${episodeNumber + 1}集` : '';

        // 格式化剧集信息
        let episodeInfoHtml = '';
        if (item.episodes && Array.isArray(item.episodes) && item.episodes.length > 0) {
            const totalEpisodes = item.episodes.length;
            const syncStatus = item.lastSyncTime ?
                `<span class="text-green-400 text-xs" title="剧集列表已同步">✓</span>` :
                `<span class="text-yellow-400 text-xs" title="使用缓存数据">⚠</span>`;
            episodeInfoHtml = `<span class="text-xs text-gray-400">共${totalEpisodes}集 ${syncStatus}</span>`;
        }

        // 格式化进度信息
        let progressHtml = '';
        if (item.playbackPosition && item.duration && item.playbackPosition > 10 && item.playbackPosition < item.duration * 0.95) {
            const percent = Math.round((item.playbackPosition / item.duration) * 100);
            const formattedTime = formatPlaybackTime(item.playbackPosition);
            const formattedDuration = formatPlaybackTime(item.duration);

            progressHtml = `
                <div class="history-progress">
                    <div class="progress-bar">
                        <div class="progress-filled" style="width:${percent}%"></div>
                    </div>
                    <div class="progress-text">${formattedTime} / ${formattedDuration}</div>
                </div>
            `;
        }

        // 为防止XSS，使用encodeURIComponent编码URL
        const safeURL = encodeURIComponent(item.url);

        // 构建历史记录项HTML，添加删除按钮，需要放在position:relative的容器中
        return `
            <div class="history-item cursor-pointer relative group" role="button" tabindex="0"
                 onclick="playFromHistory(${inlineJsArg(item.url)}, ${inlineJsArg(item.title)}, ${Number(item.episodeIndex) || 0}, ${Number(item.playbackPosition) || 0})"
                 onkeydown="if (event.target === this && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); playFromHistory(${inlineJsArg(item.url)}, ${inlineJsArg(item.title)}, ${Number(item.episodeIndex) || 0}, ${Number(item.playbackPosition) || 0}); }">
                <button type="button" onclick="event.stopPropagation(); deleteHistoryItem(${inlineJsArg(safeURL)})"
                        onkeydown="event.stopPropagation()"
                        class="touch-visible-action absolute right-2 top-2 text-gray-400 hover:text-red-400 p-1 rounded-full hover:bg-gray-800 z-10"
                        title="删除记录"
                        aria-label="删除记录 ${safeTitle}">
                    <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path>
                    </svg>
                </button>
                <div class="history-info">
                    <div class="history-title">${safeTitle}</div>
                    <div class="history-meta">
                        <span class="history-episode">${episodeText}</span>
                        ${episodeText ? '<span class="history-separator mx-1">·</span>' : ''}
                        <span class="history-source">${safeSource}</span>
                        ${episodeInfoHtml ? '<span class="history-separator mx-1">·</span>' : ''}
                        ${episodeInfoHtml}
                    </div>
                    ${progressHtml}
                    <div class="history-time">${formatTimestamp(item.timestamp)}</div>
                </div>
            </div>
        `;
    }).join('');

    // 检查是否存在较多历史记录，添加底部边距确保底部按钮不会挡住内容
    if (history.length > 5) {
        historyList.classList.add('pb-4');
    }
}

// 格式化播放时间为 mm:ss 格式
function formatPlaybackTime(seconds) {
    if (!seconds || isNaN(seconds)) return '00:00';

    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = Math.floor(seconds % 60);

    return `${minutes.toString().padStart(2, '0')}:${remainingSeconds.toString().padStart(2, '0')}`;
}

// 删除单个历史记录项
function deleteHistoryItem(encodedUrl) {
    try {
        // 解码URL
        const url = decodeURIComponent(encodedUrl);

        // 获取当前历史记录
        const history = getViewingHistory();

        // 过滤掉要删除的项
        const newHistory = history.filter(item => item.url !== url);

        // 保存回localStorage
        localStorage.setItem('viewingHistory', JSON.stringify(newHistory));

        // 重新加载历史记录显示
        loadViewingHistory();

        // 显示成功提示
        showToast('已删除该记录', 'success');
    } catch (e) {
        console.error('删除历史记录项失败:', e);
        showToast('删除记录失败', 'error');
    }
}

// 校验历史记录播放链接：优先复用 config-manager.js 的 sanitizeHistoryUrl；未加载该脚本的页面使用精简回退
function getSafeHistoryUrl(rawUrl) {
    if (typeof window !== 'undefined' && typeof window.sanitizeHistoryUrl === 'function') {
        return window.sanitizeHistoryUrl(rawUrl);
    }
    const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!trimmed || /^[\\/]{2}|^\\|^\/\\|[\u0000-\u001f\u007f]/.test(trimmed)) return '';
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) return '';
    const isAbsolute = /^https?:\/\//i.test(trimmed);
    const origin = typeof window !== 'undefined' && /^https?:\/\//i.test(window.location?.origin || '') ? window.location.origin : '';
    if (isAbsolute && !origin) return '';
    try {
        const base = origin || 'http://localhost';
        const parsed = new URL(trimmed, base);
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin !== base || parsed.username || parsed.password) return '';
        const appBase = typeof window !== 'undefined' && typeof window.SourceUtils?.getAppBasePath === 'function'
            ? window.SourceUtils.getAppBasePath()
            : '/';
        const isRootPlayerPath = /^\/(?:player|watch)\.html$/i.test(parsed.pathname);
        const isSubpathPlayerPath = appBase !== '/'
            && parsed.pathname.toLowerCase().startsWith(appBase.toLowerCase())
            && /^(?:player|watch)\.html$/i.test(parsed.pathname.slice(appBase.length));
        if (!isRootPlayerPath && !isSubpathPlayerPath) return '';
        const path = isAbsolute ? `${parsed.origin}${parsed.pathname}` : (trimmed.startsWith('/') ? parsed.pathname : parsed.pathname.slice(1));
        return `${path}${parsed.search}${parsed.hash}`;
    } catch {
        return '';
    }
}

let playFromHistorySeq = 0;
let playFromHistoryController = null;
let activePlayFromHistoryKey = '';

function cancelPlayFromHistory() {
    playFromHistorySeq += 1;
    playFromHistoryController?.abort?.();
    playFromHistoryController = null;
    activePlayFromHistoryKey = '';
}
window.cancelPlayFromHistory = cancelPlayFromHistory;

// 从历史记录播放
async function playFromHistory(url, title, episodeIndex, playbackPosition = 0) {
    // console.log('[playFromHistory in ui.js] Called with:', { url, title, episodeIndex, playbackPosition }); // Log 1
    const safeHistoryUrl = getSafeHistoryUrl(url);
    if (!safeHistoryUrl) {
        showToast('历史记录链接无效，无法播放', 'error');
        return;
    }
    const requestKey = `${safeHistoryUrl}#${Number(episodeIndex) || 0}`;
    if (playFromHistoryController && activePlayFromHistoryKey === requestKey) {
        return;
    }
    playFromHistoryController?.abort?.();
    const seq = ++playFromHistorySeq;
    const controller = new AbortController();
    playFromHistoryController = controller;
    activePlayFromHistoryKey = requestKey;
    try {
        const resolvePath = relPath => (typeof resolveUiAppPath === 'function'
            ? resolveUiAppPath(relPath)
            : (typeof window !== 'undefined' && typeof window.SourceUtils?.resolveAppPath === 'function'
                ? window.SourceUtils.resolveAppPath(relPath)
                : `/${String(relPath || '').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '')}`));
        const toRelPath = (pathname, loc) => {
            if (typeof toUiRelPathname === 'function') return toUiRelPathname(pathname, loc);
            const raw = String(pathname || '');
            const base = typeof window !== 'undefined' && typeof window.SourceUtils?.getAppBasePath === 'function'
                ? window.SourceUtils.getAppBasePath(loc)
                : '/';
            if (base !== '/' && raw.toLowerCase().startsWith(base.toLowerCase())) {
                return `/${raw.slice(base.length)}`;
            }
            if (base !== '/' && `${raw.toLowerCase()}/` === base.toLowerCase()) {
                return '/';
            }
            return raw;
        };
        let episodesList = [];
        let historyItem = null; // To store the full history item
        let syncSuccessful = false;

        // 检查viewingHistory，查找匹配的项
        const historyRaw = localStorage.getItem('viewingHistory');
        if (historyRaw) {
            const history = JSON.parse(historyRaw);
            historyItem = history.find(item => item.url === url || item.url === safeHistoryUrl);

            if (historyItem && historyItem.episodes && Array.isArray(historyItem.episodes)) {
                episodesList = historyItem.episodes; // Default to stored episodes
            }
        }

        // Always attempt to fetch fresh episode list if we have the necessary info
        if (historyItem && historyItem.vod_id && historyItem.sourceName) {
            // Show loading toast to indicate syncing
            showToast('正在同步最新剧集列表...', 'info');

            let timeoutId = null;
            try {
                // Construct the API URL for detail fetching (include customApi/customDetail for custom_* sources)
                const timestamp = new Date().getTime();
                const sourceName = String(historyItem.sourceName);
                let detailParams = '';
                if (typeof window.getDetailApiParamsForSource === 'function') {
                    detailParams = window.getDetailApiParamsForSource(sourceName);
                    if (!detailParams && sourceName.startsWith('custom_')) {
                        throw new Error('自定义API配置无效');
                    }
                }
                if (!detailParams) {
                    detailParams = `&source=${encodeURIComponent(sourceName)}`;
                    if (sourceName.startsWith('custom_')) {
                        const customApi = typeof window.getCustomApiInfo === 'function'
                            ? window.getCustomApiInfo(sourceName.slice(7))
                            : null;
                        if (!customApi || !/^https?:\/\//i.test(customApi.url || '')) {
                            throw new Error('自定义API配置无效');
                        }
                        detailParams = `&customApi=${encodeURIComponent(customApi.url)}&source=custom`;
                        if (customApi.detail && /^https?:\/\//i.test(customApi.detail)) {
                            detailParams += `&customDetail=${encodeURIComponent(customApi.detail)}`;
                        }
                    }
                }
                const apiUrl = `${resolvePath('api/detail')}?id=${encodeURIComponent(historyItem.vod_id)}${detailParams}&_t=${timestamp}`;

                timeoutId = setTimeout(() => controller.abort(), 10000); // 10 second timeout

                const response = await fetch(apiUrl, {
                    signal: controller.signal
                });
                if (seq !== playFromHistorySeq) return;

                if (response.status === 401) {
                    window.handleAuthExpired?.();
                    return;
                }
                if (!response.ok) {
                    throw new Error(`API request failed with status ${response.status}`);
                }
                const videoDetails = await response.json();
                if (seq !== playFromHistorySeq) return;

                if (videoDetails && videoDetails.episodes && videoDetails.episodes.length > 0) {
                    const oldEpisodeCount = episodesList.length;
                    episodesList = videoDetails.episodes;
                    syncSuccessful = true;

                    // Show success message with episode count info
                    const newEpisodeCount = episodesList.length;
                    if (newEpisodeCount > oldEpisodeCount) {
                        showToast(`已同步最新剧集列表 (${newEpisodeCount}集，新增${newEpisodeCount - oldEpisodeCount}集)`, 'success');
                    } else if (newEpisodeCount === oldEpisodeCount) {
                        showToast(`剧集列表已是最新 (${newEpisodeCount}集)`, 'success');
                    } else {
                        showToast(`已同步最新剧集列表 (${newEpisodeCount}集)`, 'success');
                    }

                    // 重新读取最新历史记录再局部合并，避免旧快照覆盖/复活并发变更
                    if (historyItem) {
                        const freshEpisodeNames = videoDetails.episodeNames || [];
                        const freshEpisodes = [...episodesList];
                        const syncTime = Date.now();
                        historyItem = {
                            ...historyItem,
                            episodeNames: freshEpisodeNames,
                            episodes: freshEpisodes,
                            lastSyncTime: syncTime
                        };
                        const latestRaw = localStorage.getItem('viewingHistory');
                        const latestHistory = latestRaw ? JSON.parse(latestRaw) : [];
                        if (Array.isArray(latestHistory)) {
                            const idx = latestHistory.findIndex(item => item.url === url || item.url === safeHistoryUrl);
                            if (idx !== -1) {
                                latestHistory[idx] = {
                                    ...latestHistory[idx],
                                    episodeNames: freshEpisodeNames,
                                    episodes: freshEpisodes,
                                    lastSyncTime: syncTime
                                };
                                localStorage.setItem('viewingHistory', JSON.stringify(latestHistory));
                            }
                        }
                    }
                } else {
                    showToast('未获取到最新剧集信息，使用缓存数据', 'warning');
                }
            } catch (fetchError) {
                if (seq !== playFromHistorySeq) return;
                if (fetchError.name === 'AbortError') {
                    showToast('同步剧集列表超时，使用缓存数据', 'warning');
                } else {
                    showToast('同步剧集列表失败，使用缓存数据', 'warning');
                }
            } finally {
                if (timeoutId !== null) clearTimeout(timeoutId);
            }
        } else if (historyItem) {
            showToast('无法同步剧集列表，使用缓存数据', 'info');
        }
        if (seq !== playFromHistorySeq) return;


        // 如果在历史记录中没找到，尝试使用上一个会话的集数数据
        if (episodesList.length === 0) {
            try {
                const storedEpisodes = JSON.parse(localStorage.getItem('currentEpisodes') || '[]');
                if (storedEpisodes.length > 0) {
                    episodesList = storedEpisodes;
                    // console.log(`使用localStorage中的集数数据:`, episodesList.length);
                }
            } catch (e) {
                // console.error('解析currentEpisodes失败:', e);
            }
        }

        // 将剧集列表保存到localStorage，播放器页面会读取它
        if (episodesList.length > 0) {
            localStorage.setItem('currentEpisodes', JSON.stringify(episodesList));
            // console.log(`已将剧集列表保存到localStorage，共 ${episodesList.length} 集`);
        }

        // 保存当前页面URL作为返回地址
        let currentPath;
        const currentRelPath = toRelPath(window.location.pathname, window.location).toLowerCase();
        if (currentRelPath.startsWith('/player.html') || currentRelPath.startsWith('/watch.html')) {
            currentPath = localStorage.getItem('lastPageUrl') || resolvePath('');
        } else {
            currentPath = window.location.origin + window.location.pathname + window.location.search;
        }
        localStorage.setItem('lastPageUrl', currentPath);

        // 构造播放器URL
        let playerUrl;
        const parsedHistoryUrl = new URL(safeHistoryUrl, window.location.origin);
        const sourceNameForUrl = historyItem ? historyItem.sourceName : parsedHistoryUrl.searchParams.get('source');
        const sourceCodeForUrl = historyItem ? historyItem.sourceCode || historyItem.sourceName : parsedHistoryUrl.searchParams.get('source_code');
        const idForUrl = historyItem ? historyItem.vod_id : '';


        const normalizedHistoryPath = toRelPath(parsedHistoryUrl.pathname, window.location).toLowerCase();
        if (normalizedHistoryPath === '/player.html' || normalizedHistoryPath === '/watch.html') {
            // console.log('检测到嵌套播放链接，解析真实URL');
            try {
                const nestedParams = parsedHistoryUrl.searchParams;
                const rawNestedUrl = nestedParams.get('url');
                if (normalizedHistoryPath === '/watch.html' && !rawNestedUrl) {
                    const directWatchUrl = new URL(safeHistoryUrl, window.location.origin);
                    directWatchUrl.searchParams.set('index', String(episodeIndex));
                    directWatchUrl.searchParams.set('position', String(Math.floor(playbackPosition || 0)));
                    directWatchUrl.searchParams.set('returnUrl', currentPath);
                    if (title && !directWatchUrl.searchParams.get('title')) directWatchUrl.searchParams.set('title', title);
                    if (sourceNameForUrl && !directWatchUrl.searchParams.get('source')) directWatchUrl.searchParams.set('source', sourceNameForUrl);
                    if (sourceCodeForUrl && !directWatchUrl.searchParams.get('source_code')) directWatchUrl.searchParams.set('source_code', sourceCodeForUrl);
                    if (idForUrl && !directWatchUrl.searchParams.get('id')) directWatchUrl.searchParams.set('id', idForUrl);
                    playerUrl = `${resolvePath('watch.html')}${directWatchUrl.search}${directWatchUrl.hash}`;
                } else {
                    const realVideoUrl = rawNestedUrl || safeHistoryUrl;

                    playerUrl = `${resolvePath('player.html')}?url=${encodeURIComponent(realVideoUrl)}&title=${encodeURIComponent(title)}&index=${episodeIndex}&position=${Math.floor(playbackPosition || 0)}&returnUrl=${encodeURIComponent(currentPath)}`;
                    if (sourceNameForUrl) playerUrl += `&source=${encodeURIComponent(sourceNameForUrl)}`;
                    if (sourceCodeForUrl) playerUrl += `&source_code=${encodeURIComponent(sourceCodeForUrl)}`;
                    if (idForUrl) playerUrl += `&id=${encodeURIComponent(idForUrl)}`;
                }
            } catch (e) {
                // console.error('解析嵌套URL出错:', e);
                playerUrl = `${resolvePath('player.html')}?url=${encodeURIComponent(safeHistoryUrl)}&title=${encodeURIComponent(title)}&index=${episodeIndex}&position=${Math.floor(playbackPosition || 0)}&returnUrl=${encodeURIComponent(currentPath)}`;
                if (sourceNameForUrl) playerUrl += `&source=${encodeURIComponent(sourceNameForUrl)}`;
                if (sourceCodeForUrl) playerUrl += `&source_code=${encodeURIComponent(sourceCodeForUrl)}`;
                if (idForUrl) playerUrl += `&id=${encodeURIComponent(idForUrl)}`;
            }
        } else {
            throw new Error('不支持的历史记录链接');
        }

        const destination = new URL(playerUrl, location.origin);
        if (historyItem) {
            for (const [key, value] of Object.entries({year: historyItem.movieYear, kind: historyItem.movieKind, episodeName: historyItem.episodeName})) {
                if (value) destination.searchParams.set(key, value);
            }
        }
        const safeDestination = getSafeHistoryUrl(destination.toString());
        if (!safeDestination) {
            throw new Error('目标播放链接无效');
        }
        if (seq !== playFromHistorySeq) return;
        localStorage.setItem('currentEpisodeNames', JSON.stringify(historyItem?.episodeNames || []));
        window.EpisodeContext?.write({source:sourceNameForUrl, id:idForUrl, episodes:episodesList, episodeNames:historyItem?.episodeNames || []});
        window.location.assign(safeDestination);
    } catch (e) {
        if (seq !== playFromHistorySeq) return;
        console.error('从历史记录播放失败:', e);
        showToast('打开播放页失败，请重试', 'error');
    } finally {
        if (playFromHistoryController === controller) {
            playFromHistoryController = null;
            activePlayFromHistoryKey = '';
        }
    }
}

// 添加观看历史 - 确保每个视频标题只有一条记录
// IMPORTANT: videoInfo passed to this function should include a 'showIdentifier' property
// (ideally `${sourceName}_${vod_id}`), 'sourceName', and 'vod_id'.
function addToViewingHistory(videoInfo) {
    // 密码保护校验（包含未配置主密码时的 isPasswordRequired 拦截）
    if (isUiAuthBlocked()) {
        (typeof showPasswordModal === 'function' ? showPasswordModal : window.showPasswordModal)?.();
        return;
    }
    try {
        const history = getViewingHistory();

        // Ensure videoInfo has a showIdentifier
        if (!videoInfo.showIdentifier) {
            if (videoInfo.sourceName && videoInfo.vod_id) {
                videoInfo.showIdentifier = `${videoInfo.sourceName}_${videoInfo.vod_id}`;
            } else {
                // Fallback if critical IDs are missing for the preferred identifier
                videoInfo.showIdentifier = (videoInfo.episodes && videoInfo.episodes.length > 0) ? videoInfo.episodes[0] : videoInfo.directVideoUrl;
                // console.warn(`addToViewingHistory: videoInfo for "${videoInfo.title}" was missing sourceName or vod_id for preferred showIdentifier. Generated fallback: ${videoInfo.showIdentifier}`);
            }
        }

        const existingIndex = history.findIndex(item =>
            item.title === videoInfo.title &&
            item.sourceName === videoInfo.sourceName &&
            item.showIdentifier === videoInfo.showIdentifier // Strict check using the determined showIdentifier
        );

        if (existingIndex !== -1) {
            // Exact match with showIdentifier: Update existing series entry
            const existingItem = history[existingIndex];
            const episodeChanged = existingItem.episodeIndex !== videoInfo.episodeIndex;
            existingItem.episodeIndex = videoInfo.episodeIndex;
            existingItem.timestamp = Date.now();
            existingItem.sourceName = videoInfo.sourceName || existingItem.sourceName;
            existingItem.sourceCode = videoInfo.sourceCode || existingItem.sourceCode;
            existingItem.vod_id = videoInfo.vod_id || existingItem.vod_id;
            existingItem.directVideoUrl = videoInfo.directVideoUrl || existingItem.directVideoUrl;
            existingItem.url = videoInfo.url || existingItem.url;
            const incomingPosition = Math.max(0, Number(videoInfo.playbackPosition) || 0);
            existingItem.playbackPosition = episodeChanged
                ? incomingPosition
                : (incomingPosition > 10 ? incomingPosition : (existingItem.playbackPosition || 0));
            existingItem.duration = videoInfo.duration || existingItem.duration;

            if (videoInfo.episodes && Array.isArray(videoInfo.episodes) && videoInfo.episodes.length > 0) {
                if (!existingItem.episodes ||
                    !Array.isArray(existingItem.episodes) ||
                    existingItem.episodes.length !== videoInfo.episodes.length ||
                    !videoInfo.episodes.every((ep, i) => ep === existingItem.episodes[i])) {
                    existingItem.episodes = [...videoInfo.episodes];
                    // console.log(`更新 (addToViewingHistory) "${videoInfo.title}" 的剧集数据: ${videoInfo.episodes.length}集`);
                }
            }

            history.splice(existingIndex, 1);
            history.unshift(existingItem);
            // console.log(`更新历史记录 (addToViewingHistory): "${videoInfo.title}", 第 ${videoInfo.episodeIndex !== undefined ? videoInfo.episodeIndex + 1 : 'N/A'} 集`);
        } else {
            // No exact match: Add as a new entry
            const newItem = {
                ...videoInfo, // Includes the showIdentifier we ensured is present
                timestamp: Date.now()
            };

            if (videoInfo.episodes && Array.isArray(videoInfo.episodes)) {
                newItem.episodes = [...videoInfo.episodes];
            } else {
                newItem.episodes = [];
            }

            history.unshift(newItem);
            // console.log(`创建新的历史记录 (addToViewingHistory): "${videoInfo.title}", Episode: ${videoInfo.episodeIndex !== undefined ? videoInfo.episodeIndex + 1 : 'N/A'}`);
        }

        // 限制历史记录数量为50条
        const maxHistoryItems = 50;
        if (history.length > maxHistoryItems) {
            history.splice(maxHistoryItems);
        }

        // 保存到本地存储
        localStorage.setItem('viewingHistory', JSON.stringify(history));
    } catch (e) {
        // console.error('保存观看历史失败:', e);
    }
}

// 清空观看历史
function clearViewingHistory() {
    try {
        localStorage.removeItem('viewingHistory');
        loadViewingHistory(); // 重新加载空的历史记录
        showToast('观看历史已清空', 'success');
    } catch (e) {
        // console.error('清除观看历史失败:', e);
        showToast('清除观看历史失败', 'error');
    }
}

// 点击外部关闭历史面板，并同步侧栏初始 inert 状态
document.addEventListener('DOMContentLoaded', function() {
    ['settingsPanel', 'historyPanel'].forEach(id => {
        const panel = document.getElementById(id);
        if (panel) setPanelVisibility(panel, Boolean(panel.classList?.contains?.('show')));
    });

    document.addEventListener('click', function(e) {
        const historyPanel = document.getElementById('historyPanel');
        const historyButton = document.querySelector('button[onclick="toggleHistory(event)"]');

        if (!historyPanel || !historyPanel.classList.contains('show')) return;
        if (isPanelOutsideClickBlocked(e, historyPanel, historyButton)) return;
        closeHistoryPanel();
    });
});

// 清除本地存储缓存并刷新页面
function clearLocalStorage() {
    // 确保模态框在页面上只有一个实例
    let modal = document.getElementById('messageBoxModal');
    if (modal) {
        document.body.removeChild(modal);
    }

    // 创建模态框元素（clearLocalStorage 以 showModal: false 触发，z-[70] 低于 z-[10010] 密码弹窗）
    modal = document.createElement('div');
    modal.id = 'messageBoxModal';
    modal.className = 'fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-[70]';

    modal.innerHTML = `
        <div class="bg-[#191919] rounded-lg p-6 max-w-md w-full max-h-[90vh] overflow-y-auto relative">
            <button id="closeBoxModal" type="button" aria-label="关闭" class="absolute top-4 right-4 text-gray-400 hover:text-white text-xl">&times;</button>

            <h3 class="text-xl font-bold text-red-500 mb-4">清除全部本地数据</h3>

            <div class="mb-0">
                <div class="text-sm font-medium text-gray-300 mb-2">确定要清除本站全部本地数据吗？</div>
                <div class="text-sm font-medium text-gray-300 mb-4">此操作会清空自定义源、观看历史、稍后看、标签与本地设置（含设置密码），并退出当前登录状态；<span class="text-red-500 font-bold">此操作不可恢复！</span>如只需退出当前会话，请点击「退出登录」。</div>
                <div class="flex justify-end space-x-2">
                    <button id="confirmBoxModal" type="button" class="ml-2 bg-gray-600 hover:bg-gray-700 text-white px-4 py-1 rounded">确定</button>
                    <button id="cancelBoxModal" type="button" class="ml-2 bg-pink-600 hover:bg-pink-700 text-white px-4 py-1 rounded">取消</button>
                </div>
            </div>
        </div>`;

    // 添加模态框到页面
    document.body.appendChild(modal);

    const findInModal = id => modal.querySelector?.(`#${id}`) || document.getElementById(id);
    const confirmBtn = findInModal('confirmBoxModal');
    const cancelBtn = findInModal('cancelBoxModal');
    const closeBtn = findInModal('closeBoxModal');
    let closed = false;
    let confirming = false;

    const removeModal = () => {
        closed = true;
        if (modal.parentNode) modal.parentNode.removeChild(modal);
    };

    // 添加事件监听器 - 关闭按钮
    closeBtn?.addEventListener('click', removeModal);

    // 添加事件监听器 - 确定按钮
    confirmBtn?.addEventListener('click', async function () {
        if (confirming) return;
        confirming = true;
        confirmBtn.disabled = true;
        confirmBtn.setAttribute?.('aria-busy', 'true');
        if (cancelBtn) cancelBtn.disabled = true;

        // 先调用服务端登出接口清除 HttpOnly 会话 Cookie（延后弹出密码框，确保 3 秒刷新提示可见）
        try {
            if (typeof window.logoutPassword === 'function') {
                await window.logoutPassword({ showModal: false });
            } else if (typeof logoutPassword === 'function') {
                await logoutPassword({ showModal: false });
            }
        } catch (error) {
            console.warn('清除服务端会话失败:', error);
        }

        // 清除所有localStorage数据
        localStorage.clear();

        // 清除所有非 HttpOnly cookie
        const cookies = document.cookie.split(";");
        for (let i = 0; i < cookies.length; i++) {
            const cookie = cookies[i];
            const eqPos = cookie.indexOf("=");
            const name = eqPos > -1 ? cookie.substr(0, eqPos).trim() : cookie.trim();
            if (name) {
                document.cookie = name + "=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/";
            }
        }

        if (closed) {
            window.showPasswordModal?.();
            return;
        }

        removeModal();
        showImportReloadCountdown('全部本地数据已清除', () => window.location.reload(), {
            title: '提示',
            cancelAriaLabel: '关闭并取消自动刷新',
            cancelMessage: '已取消自动刷新，请重新登录或手动刷新页面',
            onCancel: () => window.showPasswordModal?.()
        });
    });

    // 添加事件监听器 - 取消按钮
    cancelBtn?.addEventListener('click', removeModal);

    // 添加事件监听器 - 点击模态框外部关闭
    modal.addEventListener('click', function (e) {
        if (e.target === modal) {
            removeModal();
        }
    });
}

let activeImportReloadTimer = null;

// 导入/清库完成后的 3 秒自动刷新倒计时弹窗（支持取消自动刷新与全关闭途径清定时器）
function showImportReloadCountdown(message, onReload = () => window.location.reload(), options = {}) {
    if (activeImportReloadTimer !== null) {
        clearInterval(activeImportReloadTimer);
        activeImportReloadTimer = null;
    }

    let modal = document.getElementById('messageBoxModal');
    if (modal && modal.parentNode) {
        modal.parentNode.removeChild(modal);
    }

    const {
        title = '导入成功',
        cancelAriaLabel = '取消自动刷新',
        cancelMessage = '已取消自动刷新，可稍后手动刷新页面使配置完全生效',
        onCancel = null
    } = options || {};

    modal = document.createElement('div');
    modal.id = 'messageBoxModal';
    modal.className = 'fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-[70]';

    const safeTitle = escapeHtmlAttr(String(title));
    const safeCancelAria = escapeHtmlAttr(String(cancelAriaLabel));
    const safeMessage = escapeHtmlAttr(String(message ?? '配置文件导入成功'));
    modal.innerHTML = `
        <div class="bg-[#191919] rounded-lg p-6 max-w-md w-full max-h-[90vh] overflow-y-auto relative">
            <button id="closeBoxModal" type="button" class="absolute top-4 right-4 text-gray-400 hover:text-white text-xl" aria-label="${safeCancelAria}">&times;</button>

            <h3 class="text-xl font-bold text-white mb-4">${safeTitle}</h3>

            <div class="mb-4">
                <div class="text-sm font-medium text-gray-300 mb-4">${safeMessage}，<span id="countdown">3</span> 秒后自动刷新本页面。</div>
                <div class="flex justify-end">
                    <button id="cancelBoxModal" type="button" class="bg-[#444] hover:bg-[#555] text-white px-4 py-1.5 rounded text-sm">取消</button>
                </div>
            </div>
        </div>`;

    document.body.appendChild(modal);

    let countdown = 3;
    let cancelled = false;
    const findInModal = id => modal.querySelector?.(`#${id}`) || document.getElementById(id);
    const countdownElement = findInModal('countdown');

    const countdownInterval = setInterval(() => {
        if (cancelled) return;
        countdown--;
        if (countdown > 0) {
            if (countdownElement) countdownElement.textContent = String(countdown);
        } else {
            clearInterval(countdownInterval);
            if (activeImportReloadTimer === countdownInterval) {
                activeImportReloadTimer = null;
            }
            if (modal.parentNode) modal.parentNode.removeChild(modal);
            onReload();
        }
    }, 1000);
    activeImportReloadTimer = countdownInterval;

    const cancelReload = () => {
        if (cancelled) return;
        cancelled = true;
        clearInterval(countdownInterval);
        if (activeImportReloadTimer === countdownInterval) {
            activeImportReloadTimer = null;
        }
        if (modal.parentNode) modal.parentNode.removeChild(modal);
        if (cancelMessage) showToast(cancelMessage, 'info');
        onCancel?.();
    };

    findInModal('closeBoxModal')?.addEventListener('click', cancelReload);
    findInModal('cancelBoxModal')?.addEventListener('click', cancelReload);
    modal.addEventListener('click', function (e) {
        if (e.target === modal) {
            cancelReload();
        }
    });

    return { cancel: cancelReload };
}
window.showImportReloadCountdown = showImportReloadCountdown;

// 显示配置文件导入页面
function showImportBox(fun) {
    // 确保模态框在页面上只有一个实例
    let modal = document.getElementById('showImportBoxModal');
    if (modal) {
        document.body.removeChild(modal);
    }

    // 创建模态框元素
    modal = document.createElement('div');
    modal.id = 'showImportBoxModal';
    modal.className = 'fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-40';

    modal.innerHTML = `
        <div class="bg-[#191919] rounded-lg p-6 max-w-md w-full max-h-[90vh] overflow-y-auto relative">
            <button id="closeBoxModal" type="button" class="absolute top-4 right-4 text-gray-400 hover:text-white text-xl" aria-label="关闭导入弹窗">&times;</button>

            <div class="m-4">
                <div id="dropZone" class="w-full py-9 bg-[#111] rounded-2xl border border-gray-300 gap-3 grid border-dashed">
                    <div class="grid gap-1">
                        <svg class="mx-auto" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#DB2777" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                            <path d="M14 2v6h6"></path>
                            <path d="M8 13h8"></path>
                            <path d="M8 17h5"></path>
                        </svg>
                    </div>
                    <div class="grid gap-2">
                        <h4 class="text-center text-white text-sm font-medium leading-snug">将配置文件拖到此处，或手动选择文件</h4>
                    <div class="flex items-center justify-center gap-2">
                        <input type="file" id="ChooseFile" accept=".json,application/json" class="sr-only" tabindex="-1" aria-hidden="true" />
                        <button type="button" id="chooseFileBtn" class="flex w-28 h-9 px-2 flex-col bg-pink-600 rounded-full shadow text-white text-xs font-semibold leading-4 items-center justify-center cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pink-300">选择文件</button>
                        <button type="button" onclick="importConfigFromUrl()" class="flex w-28 h-9 px-2 flex-col bg-blue-600 rounded-full shadow text-white text-xs font-semibold leading-4 items-center justify-center cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300">从URL导入</button>
                    </div>
                    </div>
                </div>
            </div>
        </div>`;

    // 添加模态框到页面
    document.body.appendChild(modal);

    const removeModal = () => {
        if (modal.parentNode) modal.parentNode.removeChild(modal);
    };

    // 添加事件监听器 - 关闭按钮
    document.getElementById('closeBoxModal').addEventListener('click', removeModal);

    // 添加事件监听器 - 点击模态框外部关闭
    modal.addEventListener('click', function (e) {
        if (e.target === modal) {
            removeModal();
        }
    });

    // 添加事件监听器 - 拖拽文件
    const dropZone = document.getElementById('dropZone');
    const fileInput = document.getElementById('ChooseFile');
    const chooseFileBtn = document.getElementById('chooseFileBtn');

    if (chooseFileBtn) {
        chooseFileBtn.addEventListener('click', () => {
            fileInput?.click();
        });
    }

    const handleFile = async (file) => {
        if (!file) return;
        try {
            const ok = await fun(file);
            if (ok === true) {
                removeModal();
            }
        } catch (err) {
            console.error('导入文件处理失败:', err);
        }
    };

    dropZone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropZone.classList.add('border-blue-500');
    });

    dropZone.addEventListener('dragleave', () => {
        dropZone.classList.remove('border-blue-500');
    });

    dropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropZone.classList.remove('border-blue-500');
        const file = e.dataTransfer?.files?.[0];
        if (!file) return;
        void handleFile(file);
    });

    fileInput.addEventListener('change', () => {
        const file = fileInput.files?.[0];
        fileInput.value = '';
        if (!file) return;
        void handleFile(file);
    });
}
