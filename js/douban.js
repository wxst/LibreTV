// 豆瓣热门电影电视剧推荐功能

// 豆瓣标签列表 - 修改为默认标签
const ADULT_RECOMMEND_TAG = '成人视频';
let defaultMovieTags = ['热门', '最新', '经典', '豆瓣高分', '冷门佳片', '华语', '欧美', '韩国', '日本', '动作', '喜剧', '日综', '爱情', '科幻', '悬疑', '恐怖', '治愈'];
let defaultTvTags = ['热门', '美剧', '英剧', '韩剧', '日剧', '国产剧', '港剧', '日本动画', '综艺', '纪录片'];

// 用户标签列表 - 存储用户实际使用的标签（包含保留的系统标签和用户添加的自定义标签）
let movieTags = [];
let tvTags = [];

const MAX_DOUBAN_TAG_LENGTH = 24;
const FORBIDDEN_TAG_CHARS_RE = /[<>'"`\\]/;

function sanitizeDoubanTagText(value) {
    return String(value ?? '')
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .trim()
        .slice(0, MAX_DOUBAN_TAG_LENGTH);
}

function sanitizeDoubanTags(tags, fallbackTags = []) {
    const sourceTags = Array.isArray(tags) ? tags : fallbackTags;
    const seen = new Set();

    return sourceTags
        .map(sanitizeDoubanTagText)
        .filter(tag => tag && tag !== ADULT_RECOMMEND_TAG)
        .filter(tag => {
            const key = tag.toLowerCase();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
}

// 加载用户标签
function loadUserTags() {
    try {
        let shouldResaveTags = false;
        // 尝试从本地存储加载用户保存的标签
        const savedMovieTags = localStorage.getItem('userMovieTags');
        const savedTvTags = localStorage.getItem('userTvTags');
        
        // 如果本地存储中有标签数据，则使用它
        if (savedMovieTags) {
            const parsedMovieTags = JSON.parse(savedMovieTags);
            movieTags = sanitizeDoubanTags(parsedMovieTags, defaultMovieTags);
            shouldResaveTags = shouldResaveTags || !Array.isArray(parsedMovieTags) || movieTags.length !== parsedMovieTags.length;
        } else {
            // 否则使用默认标签
            movieTags = sanitizeDoubanTags(defaultMovieTags);
        }
        
        if (savedTvTags) {
            const parsedTvTags = JSON.parse(savedTvTags);
            tvTags = sanitizeDoubanTags(parsedTvTags, defaultTvTags);
            shouldResaveTags = shouldResaveTags || !Array.isArray(parsedTvTags) || tvTags.length !== parsedTvTags.length;
        } else {
            // 否则使用默认标签
            tvTags = sanitizeDoubanTags(defaultTvTags);
        }

        if (shouldResaveTags) {
            saveUserTags();
        }
    } catch (e) {
        console.error('加载标签失败：', e);
        // 初始化为默认值，防止错误
        movieTags = sanitizeDoubanTags(defaultMovieTags);
        tvTags = sanitizeDoubanTags(defaultTvTags);
    }
}

// 保存用户标签
function saveUserTags() {
    try {
        movieTags = sanitizeDoubanTags(movieTags, defaultMovieTags);
        tvTags = sanitizeDoubanTags(tvTags, defaultTvTags);
        localStorage.setItem('userMovieTags', JSON.stringify(movieTags));
        localStorage.setItem('userTvTags', JSON.stringify(tvTags));
    } catch (e) {
        console.error('保存标签失败：', e);
        showToast('保存标签失败', 'error');
    }
}

let doubanMovieTvCurrentSwitch = 'movie';
let doubanCurrentTag = '热门';
let doubanPageStart = 0;
let doubanTagTotal = 0; // 当前标签列表的总条数（翻页到底时回到第一页）
const doubanPageSize = 16; // 一次显示的项目数量

function isAdultRecommendTagAvailable() {
    return typeof window.shouldShowAdultRecommendTag === 'function'
        && window.shouldShowAdultRecommendTag();
}

function getCurrentDoubanBaseTags() {
    const currentTags = doubanMovieTvCurrentSwitch === 'movie' ? movieTags : tvTags;
    return sanitizeDoubanTags(currentTags);
}

function getVisibleDoubanTags() {
    const visibleTags = getCurrentDoubanBaseTags();
    if (isAdultRecommendTagAvailable()) {
        visibleTags.push(ADULT_RECOMMEND_TAG);
    }
    return visibleTags;
}

function ensureValidDoubanTag() {
    if (doubanCurrentTag === ADULT_RECOMMEND_TAG && !isAdultRecommendTagAvailable()) {
        doubanCurrentTag = '热门';
        doubanPageStart = 0;
        doubanTagTotal = 0;
        return true;
    }
    return false;
}

function refreshDoubanAdultTagState() {
    const tagChanged = ensureValidDoubanTag();
    renderDoubanTags();

    const doubanArea = document.getElementById('doubanArea');
    const shouldReload = tagChanged || doubanCurrentTag === ADULT_RECOMMEND_TAG;
    if (!shouldReload) return;

    if (doubanArea && doubanArea.classList.contains('hidden')) {
        cancelDoubanRequests();
        clearDoubanAutoLoadTimer();
        doubanRenderSeq++;
        const resultsContainer = document.getElementById('douban-results');
        if (resultsContainer) resultsContainer.innerHTML = '';
        doubanHiddenCount = 0;
        doubanAutoLoads = 0;
        updateDoubanHiddenNote();
        return;
    }

    if (localStorage.getItem('doubanEnabled') === 'true') {
        renderRecommend(doubanCurrentTag, doubanPageSize, doubanPageStart);
    }
}

// 组合筛选（类型 / 地区 / 年代 / 排序）：打开筛选面板时，列表改为按筛选条件加载，并支持“加载更多”
let doubanFilterState = window.DoubanFilter ? window.DoubanFilter.readState() : null;
let doubanFilterStart = 0;

function isDoubanFilterMode() {
    return Boolean(doubanFilterState?.open);
}

function setDoubanFilterOpen(open) {
    if (!doubanFilterState) return;
    doubanFilterState.open = open;
    window.DoubanFilter.writeState(doubanFilterState);
}

function setDoubanButtonVisible(id, visible) {
    const button = document.getElementById(id);
    if (button) button.style.display = visible ? '' : 'none';
}

function renderDoubanFilterPanel() {
    const panel = document.getElementById('douban-filter-panel');
    const filterMode = isDoubanFilterMode();
    setDoubanButtonVisible('douban-refresh', !filterMode);
    if (!filterMode) setDoubanButtonVisible('douban-more', false);
    if (!panel || !doubanFilterState) return;
    panel.hidden = !filterMode;
    if (!filterMode) {
        panel.replaceChildren();
        return;
    }
    const kind = doubanMovieTvCurrentSwitch;
    window.DoubanFilter.renderPanel(panel, kind, doubanFilterState[kind], nextFilter => {
        doubanFilterState[kind] = nextFilter;
        window.DoubanFilter.writeState(doubanFilterState);
        renderDoubanFilterPanel();
        loadDoubanFilterResults(true);
    });
}

function toggleDoubanFilter() {
    setDoubanFilterOpen(!isDoubanFilterMode());
    renderDoubanTags();
    if (localStorage.getItem('doubanEnabled') === 'true') {
        renderRecommend(doubanCurrentTag, doubanPageSize, doubanPageStart);
    }
}

function loadDoubanFilterResults(reset = true) {
    const container = document.getElementById('douban-results');
    if (!container || !doubanFilterState) return;
    clearDoubanAutoLoadTimer();
    const requestId = ++doubanRenderSeq;
    const isCurrentRequest = () => requestId === doubanRenderSeq;
    const kind = doubanMovieTvCurrentSwitch;
    const filter = doubanFilterState[kind];
    const start = reset ? 0 : doubanFilterStart;
    const moreButton = document.getElementById('douban-more');

    if (reset) {
        window.SourceAvailability?.clearQueue?.();
        showDoubanLoadingOverlay(container);
        setDoubanButtonVisible('douban-more', false);
    } else if (moreButton) {
        moreButton.disabled = true;
        moreButton.textContent = '加载中…';
    }

    const target = window.DoubanFilter.buildRecommendUrl(kind, filter, start);
    return fetchDoubanDataShared(target)
        .then(data => {
            if (!isCurrentRequest()) return;
            const page = window.DoubanFilter.mapRecommend(data);
            doubanFilterStart = start + page.received;
            renderDoubanCards({ subjects: page.subjects }, container, {
                append: !reset,
                emptyText: '没有符合条件的影片，换个条件试试'
            });
            setDoubanButtonVisible('douban-more', page.received > 0 && doubanFilterStart < page.total);
        })
        .catch(error => {
            if (!isCurrentRequest()) return;
            console.error('豆瓣筛选加载失败：', error);
            if (reset) {
                container.innerHTML = `
                    <div class="col-span-full text-center py-8" data-douban-error="true">
                        <div class="text-red-400">❌ 筛选结果加载失败，请稍后重试</div>
                        <div class="text-gray-500 text-sm mt-2">可以先关闭“筛选”，用上方标签浏览</div>
                        <button type="button" class="lt-btn lt-btn-sm mt-3" data-douban-retry>重试</button>
                    </div>
                `;
                container.querySelector?.('[data-douban-retry]')?.addEventListener?.('click', () => {
                    loadDoubanFilterResults(true);
                });
            } else {
                showToast('加载失败，请稍后重试', 'error');
            }
        })
        .finally(() => {
            if (!isCurrentRequest()) return;
            if (moreButton) {
                moreButton.disabled = false;
                moreButton.textContent = '加载更多';
            }
        });
}

function showDoubanLoadingOverlay(container) {
    container.classList.add('relative');
    container.querySelector('.douban-loading-overlay')?.remove();
    container.insertAdjacentHTML('beforeend', `
        <div class="douban-loading-overlay absolute inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-10">
            <div class="flex items-center justify-center">
                <div class="w-6 h-6 border-2 border-pink-500 border-t-transparent rounded-full animate-spin inline-block"></div>
                <span class="text-pink-500 ml-4">加载中...</span>
            </div>
        </div>
    `);
}

// 找不到播放源的豆瓣条目自动隐藏（可点“显示”看回来）；筛选模式下隐藏太多时自动补一页
let doubanHiddenCount = 0;
let doubanAutoLoads = 0;
let doubanAutoLoadTimer = null;
const DOUBAN_MIN_VISIBLE = 12;

function clearDoubanAutoLoadTimer() {
    if (doubanAutoLoadTimer !== null) {
        clearTimeout(doubanAutoLoadTimer);
        doubanAutoLoadTimer = null;
    }
}

function updateDoubanHiddenNote() {
    const note = document.getElementById('douban-hidden-note');
    if (!note) return;
    note.hidden = doubanHiddenCount === 0;
    const count = note.querySelector('[data-hidden-count]');
    if (count) count.textContent = String(doubanHiddenCount);
}

function toggleDoubanUnavailable() {
    const container = document.getElementById('douban-results');
    const button = document.querySelector('#douban-hidden-note button');
    if (!container || !button) return;
    const showing = container.classList.toggle('show-unavailable');
    button.textContent = showing ? '隐藏' : '显示';
    button.setAttribute('aria-pressed', String(showing));
}

function visibleDoubanCards(container) {
    return [...container.children].filter(card => card.dataset.doubanCard && !card.classList.contains('douban-unavailable')).length;
}

function maybeAutoLoadMoreDouban(container) {
    if (!isDoubanFilterMode() || doubanAutoLoads >= 3) return;
    clearDoubanAutoLoadTimer();
    doubanAutoLoadTimer = setTimeout(() => {
        doubanAutoLoadTimer = null;
        if (!isDoubanFilterMode() || container?.isConnected === false) return;
        const moreButton = document.getElementById('douban-more');
        const canLoadMore = moreButton && moreButton.style.display !== 'none' && !moreButton.disabled;
        if (canLoadMore && visibleDoubanCards(container) < DOUBAN_MIN_VISIBLE) {
            doubanAutoLoads++;
            loadDoubanFilterResults(false);
        }
    }, 800);
}

// Douban sends a generic picture (…/pics/subject/movie_normal.png) for titles without a poster yet.
function isDoubanDefaultPoster(url) {
    return /doubanio\.com\/f\/|\/pics\/subject\/|_default/.test(String(url || ''));
}

function resolveDoubanItemKind(item) {
    if (item?.type === 'tv' || item?.type === 'movie') return item.type;
    return doubanMovieTvCurrentSwitch === 'tv' ? 'tv' : 'movie';
}

function checkDoubanCardAvailability(card, item, container) {
    if (!window.SourceAvailability) return;
    const request = {
        title: item.title,
        year: item.year || '',
        kind: resolveDoubanItemKind(item),
        isWanted: () => card.isConnected
    };
    window.SourceAvailability.check(request).then(available => {
        if (available && isDoubanDefaultPoster(item.cover)) {
            const cover = window.SourceAvailability.coverOf(request);
            const image = card.querySelector('img');
            if (cover && image) {
                if (image.dataset) {
                    image.dataset.originalSrc = cover;
                    delete image.dataset.proxyFallbackTried;
                    delete image.dataset.isPlaceholder;
                }
                image.setAttribute?.('data-original-src', cover);
                image.removeAttribute?.('data-proxy-fallback-tried');
                image.removeAttribute?.('data-is-placeholder');
                image.classList?.remove('object-contain');
                image.classList?.add('object-cover');
                image.onerror = function() {
                    window.setImageProxyFallback?.(this, this.dataset?.originalSrc || cover, '暂无封面');
                };
                image.src = cover;
            }
        }
        if (available !== false || !card.isConnected) return;
        card.classList.add('douban-unavailable');
        doubanHiddenCount++;
        updateDoubanHiddenNote();
        maybeAutoLoadMoreDouban(container);
    });
}

let doubanInitialized = false;
// 最近一次推荐请求的序号：只有最新请求的结果会被渲染
let doubanRenderSeq = 0;
let adultRecommendController = null;
// 进行中的豆瓣列表请求（按请求地址共享），重复调用不会再次请求
const doubanInflightRequests = new Map();

function cancelDoubanRequests() {
    doubanRenderSeq++;
    adultRecommendController?.abort?.();
    adultRecommendController = null;
    clearDoubanAutoLoadTimer();
    window.SourceAvailability?.clearQueue?.();
}
window.cancelDoubanRequests = cancelDoubanRequests;

function fetchDoubanDataShared(url) {
    if (!doubanInflightRequests.has(url)) {
        const request = fetchDoubanData(url).finally(() => doubanInflightRequests.delete(url));
        doubanInflightRequests.set(url, request);
    }
    return doubanInflightRequests.get(url);
}

function isDoubanAuthBlocked() {
    if (typeof window !== 'undefined' && typeof window.isUiAuthBlocked === 'function') {
        return Boolean(window.isUiAuthBlocked());
    }
    return typeof window !== 'undefined' && typeof window.isAuthReadyForApp === 'function'
        ? !window.isAuthReadyForApp()
        : false;
}

function hasRealDoubanCards(container) {
    return Boolean(container?.querySelector?.('[data-douban-card], .douban-loading-overlay'));
}

// 初始化豆瓣功能
function initDouban() {
    // 密码验证通过后会再次调用：只刷新显示状态，避免重复绑定事件和重复加载封面
    if (doubanInitialized) {
        if (!hasActiveSearchEntryForDouban()) {
            updateDoubanVisibility();
        }
        return;
    }
    doubanInitialized = true;

    // 先准备标签和切换状态，再按显示状态加载一次推荐内容
    loadUserTags();
    renderDoubanMovieTvSwitch();
    renderDoubanTags();
    setupDoubanRefreshBtn();
    const moreButton = document.getElementById('douban-more');
    if (moreButton) moreButton.onclick = () => loadDoubanFilterResults(false);

    // 设置豆瓣开关的初始状态（外观由 theme.css 的 :checked 选择器驱动）
    const doubanToggle = document.getElementById('doubanToggle');
    if (doubanToggle) {
        const isEnabled = localStorage.getItem('doubanEnabled') === 'true';
        doubanToggle.checked = isEnabled;

        // 添加事件监听
        doubanToggle.addEventListener('change', function(e) {
            localStorage.setItem('doubanEnabled', e.target.checked);
            // 更新显示状态
            updateDoubanVisibility();
        });
        
        // 等待密码状态检查完成后再做首次数据拉取，避免未登录触发 401 错误卡片或搜索入口闪烁
        if (typeof window.waitForPasswordReady === 'function') {
            window.waitForPasswordReady().then(() => {
                if (!isDoubanAuthBlocked() && !hasActiveSearchEntryForDouban()) {
                    updateDoubanVisibility();
                }
            });
        } else if (!hasActiveSearchEntryForDouban()) {
            updateDoubanVisibility();
        }

        // 滚动到页面顶部
        window.scrollTo(0, 0);
    }
}

// 根据设置更新豆瓣区域的显示状态
function updateDoubanVisibility() {
    const doubanArea = document.getElementById('doubanArea');
    if (!doubanArea) return;
    
    const isEnabled = localStorage.getItem('doubanEnabled') === 'true';
    const isSearching = document.getElementById('resultsArea') && 
        !document.getElementById('resultsArea').classList.contains('hidden');
    
    // 只有在启用且没有搜索结果显示时才显示豆瓣区域
    window.renderHomeGuide?.();
    if (isEnabled && !isSearching && !isDoubanAuthBlocked()) {
        doubanArea.classList.remove('hidden');
        const resultsContainer = document.getElementById('douban-results');
        // 如果豆瓣结果为空或仅剩旧错误占位内容，重新加载
        if (resultsContainer && (resultsContainer.children.length === 0 || !hasRealDoubanCards(resultsContainer))) {
            renderRecommend(doubanCurrentTag, doubanPageSize, doubanPageStart);
        }
    } else {
        doubanArea.classList.add('hidden');
    }
}

function switchDoubanKind(kind) {
    const targetKind = kind === 'tv' ? 'tv' : 'movie';
    if (doubanMovieTvCurrentSwitch === targetKind) return;
    const movieToggle = document.getElementById('douban-movie-toggle');
    const tvToggle = document.getElementById('douban-tv-toggle');
    if (movieToggle && tvToggle) {
        const activeToggle = targetKind === 'movie' ? movieToggle : tvToggle;
        const inactiveToggle = targetKind === 'movie' ? tvToggle : movieToggle;
        activeToggle.classList.add('bg-pink-600', 'text-white');
        activeToggle.classList.remove('text-gray-300');
        activeToggle.setAttribute?.('aria-pressed', 'true');
        inactiveToggle.classList.remove('bg-pink-600', 'text-white');
        inactiveToggle.classList.add('text-gray-300');
        inactiveToggle.setAttribute?.('aria-pressed', 'false');
    }

    clearDoubanAutoLoadTimer();
    doubanMovieTvCurrentSwitch = targetKind;
    doubanCurrentTag = '热门';
    doubanPageStart = 0;
    doubanTagTotal = 0;

    // 重新加载豆瓣内容
    renderDoubanTags(targetKind === 'movie' ? movieTags : tvTags);

    // 换一批按钮事件监听
    setupDoubanRefreshBtn();

    // 初始加载热门内容
    if (localStorage.getItem('doubanEnabled') === 'true') {
        renderRecommend(doubanCurrentTag, doubanPageSize, doubanPageStart);
    }
}

// 渲染电影/电视剧切换器
function renderDoubanMovieTvSwitch() {
    const movieToggle = document.getElementById('douban-movie-toggle');
    const tvToggle = document.getElementById('douban-tv-toggle');

    if (!movieToggle || !tvToggle) return;

    movieToggle.addEventListener('click', () => switchDoubanKind('movie'));
    tvToggle.addEventListener('click', () => switchDoubanKind('tv'));
}

// 渲染豆瓣标签选择器
function renderDoubanTags(tags) {
    const tagContainer = document.getElementById('douban-tags');
    if (!tagContainer) return;

    ensureValidDoubanTag();

    // 确定当前应该使用的标签列表（若调用方传入 tags 则优先使用）
    const baseTags = Array.isArray(tags) ? sanitizeDoubanTags(tags) : getCurrentDoubanBaseTags();
    const currentTags = [...baseTags];
    if (isAdultRecommendTagAvailable()) {
        currentTags.push(ADULT_RECOMMEND_TAG);
    }
    
    // 清空标签容器
    tagContainer.innerHTML = '';

    // 先添加标签管理按钮
    const manageBtn = document.createElement('button');
    manageBtn.className = 'py-1.5 px-3.5 rounded text-sm font-medium transition-all duration-300 bg-[#1a1a1a] text-gray-300 hover:bg-pink-700 hover:text-white border border-[#333] hover:border-white';
    manageBtn.innerHTML = '<span class="flex items-center"><svg class="w-3 h-3 mr-1" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 6v6m0 0v6m0-6h6m-6 0H6"></path></svg>管理标签</span>';
    manageBtn.onclick = function() {
        showTagManageModal();
    };
    tagContainer.appendChild(manageBtn);

    const filterMode = isDoubanFilterMode();
    if (doubanFilterState) {
        const filterBtn = document.createElement('button');
        filterBtn.id = 'douban-filter-toggle';
        filterBtn.className = 'douban-filter-toggle py-1.5 px-3.5 rounded text-sm font-medium transition-all duration-300 border ' +
            (filterMode ? 'bg-pink-600 text-white shadow-md border-white' : 'bg-[#1a1a1a] text-gray-300 hover:bg-pink-700 hover:text-white border-[#333] hover:border-white');
        filterBtn.setAttribute('aria-expanded', String(filterMode));
        filterBtn.setAttribute('aria-controls', 'douban-filter-panel');
        filterBtn.innerHTML = '<span class="flex items-center"><svg class="w-3 h-3 mr-1" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 4h18l-7 8v6l-4 2v-8L3 4z"></path></svg>筛选</span>';
        filterBtn.onclick = toggleDoubanFilter;
        tagContainer.appendChild(filterBtn);
    }

    // 添加所有标签
    currentTags.forEach(tag => {
        const btn = document.createElement('button');
        
        // 设置样式
        let btnClass = 'py-1.5 px-3.5 rounded text-sm font-medium transition-all duration-300 border ';
        
        // 当前选中的标签使用高亮样式（筛选模式下标签不高亮）
        if (tag === doubanCurrentTag && !filterMode) {
            btnClass += 'bg-pink-600 text-white shadow-md border-white';
        } else {
            btnClass += 'bg-[#1a1a1a] text-gray-300 hover:bg-pink-700 hover:text-white border-[#333] hover:border-white';
        }
        
        btn.className = btnClass;
        btn.textContent = tag;
        
        btn.onclick = function() {
            // 点快捷标签即退出筛选模式
            if (doubanCurrentTag !== tag || isDoubanFilterMode()) {
                setDoubanFilterOpen(false);
                doubanCurrentTag = tag;
                doubanPageStart = 0;
                doubanTagTotal = 0;
                renderDoubanTags();
                renderRecommend(doubanCurrentTag, doubanPageSize, doubanPageStart);
            }
        };
        
        tagContainer.appendChild(btn);
    });

    renderDoubanFilterPanel();
}

// 设置换一批按钮事件
function setupDoubanRefreshBtn() {
    // 修复ID，使用正确的ID douban-refresh 而不是 douban-refresh-btn
    const btn = document.getElementById('douban-refresh');
    if (!btn) return;
    
    btn.onclick = function() {
        const container = document.getElementById('douban-results');
        if (container && !hasRealDoubanCards(container)) {
            doubanPageStart = 0;
        } else {
            doubanPageStart += doubanPageSize;
            // 列表不长的标签（如纪录片）翻到底就回到第一页，不显示空白页
            if (doubanPageStart > 9 * doubanPageSize || (doubanTagTotal && doubanPageStart >= doubanTagTotal)) {
                doubanPageStart = 0;
            }
        }
        
        renderRecommend(doubanCurrentTag, doubanPageSize, doubanPageStart);
    };
}

// 渲染热门推荐内容
function renderRecommend(tag, pageLimit, pageStart) {
    const container = document.getElementById("douban-results");
    if (!container) return;

    clearDoubanAutoLoadTimer();
    adultRecommendController?.abort?.();
    adultRecommendController = null;
    window.SourceAvailability?.clearQueue?.();

    if (isDoubanFilterMode()) {
        return loadDoubanFilterResults(true);
    }

    const requestId = ++doubanRenderSeq;
    const isCurrentRequest = () => requestId === doubanRenderSeq;

    showDoubanLoadingOverlay(container);

    if (tag === ADULT_RECOMMEND_TAG) {
        return renderAdultRecommend(pageLimit, pageStart, isCurrentRequest);
    }

    const target = window.DoubanFilter.buildTagUrl(doubanMovieTvCurrentSwitch, tag, pageStart, pageLimit);

    // 相同的请求共享同一份数据，但只有最新一次调用会渲染，避免同一批封面被渲染两次
    return fetchDoubanDataShared(target)
        .then(data => {
            if (!isCurrentRequest()) return;
            const page = window.DoubanFilter.mapRecommend(data);
            doubanTagTotal = page.total;
            renderDoubanCards(page, container);
        })
        .catch(error => {
            if (!isCurrentRequest()) return;
            console.error("获取豆瓣数据失败：", error);
            container.innerHTML = `
                <div class="col-span-full text-center py-8" data-douban-error="true">
                    <div class="text-red-400">❌ 获取豆瓣数据失败，请稍后重试</div>
                    <div class="text-gray-500 text-sm mt-2">提示：使用VPN可能有助于解决此问题</div>
                    <button type="button" class="lt-btn lt-btn-sm mt-3" data-douban-retry>重试</button>
                </div>
            `;
            container.querySelector?.('[data-douban-retry]')?.addEventListener?.('click', () => {
                renderRecommend(tag, pageLimit, pageStart);
            });
        });
}

function getAdultRecommendPage(pageLimit, pageStart) {
    const limit = Number.parseInt(pageLimit, 10) || doubanPageSize;
    const start = Number.parseInt(pageStart, 10) || 0;
    return Math.max(1, Math.floor(start / limit) + 1);
}

async function renderAdultRecommend(pageLimit, pageStart, isCurrentRequest = () => true) {
    const container = document.getElementById("douban-results");
    if (!container) return;

    const adultApiIds = typeof window.getSelectedAdultApiIds === 'function'
        ? window.getSelectedAdultApiIds()
        : [];

    if (!isAdultRecommendTagAvailable() || adultApiIds.length === 0) {
        if (isCurrentRequest()) renderDoubanCards({ subjects: [] }, container);
        return;
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    adultRecommendController?.abort?.();
    adultRecommendController = controller;
    try {
        const page = getAdultRecommendPage(pageLimit, pageStart);
        const batches = await Promise.all(adultApiIds.map(async apiId => {
            if (typeof fetchLatestByAPI !== 'function' || controller?.signal?.aborted) return [];
            return fetchLatestByAPI(apiId, page, controller?.signal);
        }));
        if (controller?.signal?.aborted || !isCurrentRequest()) return;

        const filteredBatches = batches.map(batch =>
            (Array.isArray(batch) ? batch : []).filter(item =>
                typeof matchesYellowContent !== 'function' || matchesYellowContent(item)
            )
        );
        const adultResults = [];
        const maxLen = filteredBatches.reduce((max, batch) => Math.max(max, batch.length), 0);
        for (let i = 0; i < maxLen && adultResults.length < pageLimit; i++) {
            for (const batch of filteredBatches) {
                if (i < batch.length && adultResults.length < pageLimit) {
                    adultResults.push(batch[i]);
                }
            }
        }

        if (isCurrentRequest()) renderAdultCards(adultResults, container);
    } catch (error) {
        if (controller?.signal?.aborted || !isCurrentRequest()) return;
        console.error("获取成人视频数据失败：", error);
        container.innerHTML = `
            <div class="col-span-full text-center py-8" data-douban-error="true">
                <div class="text-red-400">❌ 获取成人视频数据失败，请稍后重试</div>
                <button type="button" class="lt-btn lt-btn-sm mt-3" data-douban-retry>重试</button>
            </div>
        `;
        container.querySelector?.('[data-douban-retry]')?.addEventListener?.('click', () => {
            renderRecommend(ADULT_RECOMMEND_TAG, pageLimit, pageStart);
        });
    } finally {
        if (adultRecommendController === controller) {
            adultRecommendController = null;
        }
    }
}

function renderAdultCards(items, container) {
    const fragment = document.createDocumentFragment();

    if (!items || items.length === 0) {
        const emptyEl = document.createElement("div");
        emptyEl.className = "col-span-full text-center py-8";
        emptyEl.innerHTML = `
            <div class="text-pink-500">❌ 暂无数据，请尝试其他分类或刷新</div>
        `;
        fragment.appendChild(emptyEl);
    } else {
        items.forEach(item => {
            const card = document.createElement("div");
            card.className = "douban-card bg-[#111] hover:bg-[#222] transition-all duration-300 rounded-lg overflow-hidden flex flex-col transform hover:scale-105 shadow-md hover:shadow-lg";

            const rawTitle = item.vod_name || '未知视频';
            const safeTitle = escapeHtmlAttr(rawTitle);
            const sourceName = escapeHtmlAttr(item.source_name || '');
            const originalCoverUrl = normalizeImageUrl(item.vod_pic, item.api_url || API_SITES[item.source_code]?.api || '');

            card.innerHTML = `
                <div class="relative w-full aspect-[2/3] overflow-hidden cursor-pointer" data-quick-entry>
                    ${buildPosterImageHtml(originalCoverUrl, safeTitle)}
                    <div class="absolute inset-0 bg-gradient-to-t from-black to-transparent opacity-60"></div>
                    <div class="absolute bottom-2 left-2 bg-pink-500/80 text-white text-xs px-2 py-1 rounded-sm">
                        ${ADULT_RECOMMEND_TAG}
                    </div>
                    ${sourceName ? `
                    <div class="absolute bottom-2 right-2 bg-black/70 text-white text-xs px-2 py-1 rounded-sm">
                        ${sourceName}
                    </div>` : ''}
                </div>
                <div class="p-2 text-center bg-[#111]">
                    <button data-quick-entry
                            class="text-sm font-medium text-white truncate w-full hover:text-pink-400 transition"
                            title="${safeTitle}">
                        ${safeTitle}
                    </button>
                </div>
            `;

            card.dataset.doubanCard = 'true';
            const openAdultQuickPlay = () => {
                QuickPlay.open({ ...QuickPlay.logic.identity(item), id: item.vod_id, source: item.source_code });
            };
            card.querySelectorAll('[data-quick-entry]').forEach(entry => entry.addEventListener('click', event => {
                if (event?.target?.closest?.('a')) return;
                event?.stopPropagation?.();
                openAdultQuickPlay();
            }));
            card.addEventListener('click', event => {
                const target = event?.target;
                if (target && target !== card && typeof target.closest === 'function' && target.closest('a, button, [data-watch-later], [data-quick-entry]')) return;
                openAdultQuickPlay();
            });
            fragment.appendChild(card);
        });
    }

    doubanHiddenCount = 0;
    doubanAutoLoads = 0;
    updateDoubanHiddenNote();
    container.innerHTML = "";
    container.appendChild(fragment);
}

function buildPosterImageHtml(originalCoverUrl, safeTitle) {
    if (originalCoverUrl) {
        const safeCoverUrl = escapeHtmlAttr(originalCoverUrl);
        return `<img src="${safeCoverUrl}" data-original-src="${safeCoverUrl}" alt="${safeTitle}"
                        class="w-full h-full object-cover transition-transform duration-500 hover:scale-110"
                        onerror="window.setImageProxyFallback(this, this.dataset.originalSrc, '暂无封面')"
                        loading="lazy" referrerpolicy="no-referrer">`;
    }
    const placeholderUrl = typeof createImagePlaceholder === 'function'
        ? createImagePlaceholder('暂无封面')
        : (typeof window !== 'undefined' && typeof window.createImagePlaceholder === 'function'
            ? window.createImagePlaceholder('暂无封面')
            : '');
    if (placeholderUrl) {
        return `<img src="${escapeHtmlAttr(placeholderUrl)}" alt="${safeTitle}"
                        class="w-full h-full object-contain" loading="lazy">`;
    }
    return `<div class="w-full h-full flex items-center justify-center bg-[#111827] text-gray-400 text-xs" role="img" aria-label="${safeTitle}">暂无封面</div>`;
}

async function fetchDoubanData(url) {
    // 添加超时控制
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000); // 10秒超时
    
    // 设置请求选项（不设置浏览器禁止的 User-Agent / Referer 请求头）
    const fetchOptions = {
        signal: controller.signal,
        headers: {
            'Accept': 'application/json, text/plain, */*',
        }
    };

    try {
        const proxiedUrl = PROXY_URL + encodeURIComponent(url);
            
        // 尝试直接访问（豆瓣API可能允许部分CORS请求）
        const response = await fetch(proxiedUrl, fetchOptions);
        clearTimeout(timeoutId);
        
        if (response.status === 401) {
            window.handleAuthExpired?.();
        }
        if (!response.ok) {
            throw new Error(`HTTP error! Status: ${response.status}`);
        }
        
        return await response.json();
    } catch (err) {
        clearTimeout(timeoutId);
        console.error("豆瓣 API 请求失败：", err);
        throw err;
    }
}

// 抽取渲染豆瓣卡片的逻辑到单独函数
function renderDoubanCards(data, container, options = {}) {
    // 创建文档片段以提高性能
    const fragment = document.createDocumentFragment();
    const subjects = Array.isArray(data.subjects)
        ? data.subjects.filter(item => typeof matchesYellowContent !== 'function' ||
            (typeof isYellowContentFilterEnabled === 'function' && !isYellowContentFilterEnabled()) ||
            !matchesYellowContent(item))
        : [];
    
    // 如果没有数据
    if (subjects.length === 0) {
        const emptyEl = document.createElement("div");
        emptyEl.className = "col-span-full text-center py-8";
        emptyEl.innerHTML = `
            <div class="text-pink-500">❌ ${escapeHtmlAttr(options.emptyText || '暂无数据，请尝试其他分类或刷新')}</div>
        `;
        fragment.appendChild(emptyEl);
    } else {
        // 循环创建每个影视卡片
        subjects.forEach(item => {
            const card = document.createElement("div");
            card.className = "douban-card bg-[#111] hover:bg-[#222] transition-all duration-300 rounded-lg overflow-hidden flex flex-col transform hover:scale-105 shadow-md hover:shadow-lg";
            
            // 生成卡片内容，确保安全显示（防止XSS）
            const safeTitle = escapeHtmlAttr(item.title || '');
            
            const safeRate = escapeHtmlAttr(item.rate || '');
            
            const originalCoverUrl = normalizeImageUrl(item.cover);
            
            // 为不同设备优化卡片布局
            card.innerHTML = `
                <div class="relative w-full aspect-[2/3] overflow-hidden cursor-pointer" data-quick-entry>
                    ${buildPosterImageHtml(originalCoverUrl, safeTitle)}
                    <div class="absolute inset-0 bg-gradient-to-t from-black to-transparent opacity-60"></div>
                    ${safeRate ? `<div class="absolute bottom-2 left-2 bg-black/70 text-white text-xs px-2 py-1 rounded-sm">
                        <span class="text-yellow-400">★</span> ${safeRate}
                    </div>` : `<div class="douban-unrated-badge" title="豆瓣评分人数不足，暂未给出评分">暂无评分</div>`}
                    <div class="douban-unavailable-badge">暂无播放源</div>
                    <div class="absolute bottom-2 right-2 bg-black/70 text-white text-xs px-2 py-1 rounded-sm hover:bg-[#333] transition-colors">
                        <a href="${escapeHtmlAttr(item.url)}" target="_blank" rel="noopener noreferrer" title="在豆瓣查看" onclick="event.stopPropagation();">
                            🔗
                        </a>
                    </div>
                </div>
                <div class="p-2 text-center bg-[#111]">
                    <button data-quick-entry
                            class="text-sm font-medium text-white truncate w-full hover:text-pink-400 transition"
                            title="${safeTitle}">
                        ${safeTitle}
                    </button>
                    ${item.meta ? `<div class="douban-card-meta">${escapeHtmlAttr(item.meta)}</div>` : ''}
                    <button data-watch-later class="text-xs text-gray-300 mt-2" type="button">稍后看</button>
                </div>
            `;
            
            const openDoubanQuickPlay = () => {
                QuickPlay.open({ title: item.title, year: item.year || '', kind: resolveDoubanItemKind(item) });
            };
            card.querySelectorAll('[data-quick-entry]').forEach(entry => entry.addEventListener('click', event => {
                if (event?.target?.closest?.('a')) return;
                event?.stopPropagation?.();
                openDoubanQuickPlay();
            }));
            card.querySelector('[data-watch-later]')?.addEventListener('click', event => {
                event?.stopPropagation?.();
                LibreExperience.addWatchLater({title:item.title,year:item.year || '',kind:resolveDoubanItemKind(item)});
                window.renderWatchLater?.();
                showToast('已加入稍后看', 'success');
            });
            card.addEventListener('click', event => {
                const target = event?.target;
                if (target && target !== card && typeof target.closest === 'function' && target.closest('a, button, [data-watch-later], [data-quick-entry]')) return;
                openDoubanQuickPlay();
            });
            card.dataset.doubanCard = 'true';
            fragment.appendChild(card);
            if (options.checkAvailability !== false) checkDoubanCardAvailability(card, item, container);
        });
    }
    
    if (!options.append) {
        doubanHiddenCount = 0;
        doubanAutoLoads = 0;
        updateDoubanHiddenNote();
    }

    // 加载更多时追加到末尾（空结果不追加提示）；否则清空后替换
    if (options.append) {
        container.querySelector('.douban-loading-overlay')?.remove();
        if (subjects.length) container.appendChild(fragment);
        return;
    }
    container.innerHTML = "";
    container.appendChild(fragment);
}

// 重置到首页
function resetToHome() {
    window.cancelActiveSearch?.();
    cancelDoubanRequests();
    resetSearchArea();
    window.renderHomeGuide?.();
    updateDoubanVisibility();
}

// 加载豆瓣首页内容
document.addEventListener('DOMContentLoaded', initDouban);
function hasActiveSearchEntryForDouban() {
    if (typeof window.hasActiveSearchQuery === 'function') {
        return window.hasActiveSearchQuery();
    }
    const isSearching = document.getElementById('resultsArea') &&
        !document.getElementById('resultsArea').classList.contains('hidden');
    if (isSearching) return true;
    try {
        const loc = window.location;
        const pathname = String(loc?.pathname || '');
        const basePath = typeof window !== 'undefined' && typeof window.SourceUtils?.getAppBasePath === 'function'
            ? window.SourceUtils.getAppBasePath(loc)
            : '/';
        const relPath = basePath !== '/' && pathname.startsWith(basePath)
            ? `/${pathname.slice(basePath.length)}`
            : pathname;
        if (relPath.startsWith('/s=') && decodeURIComponent(relPath.slice(3)).trim()) return true;
        const params = new URLSearchParams(String(loc?.search || ''));
        if (String(params.get('s') || '').trim()) return true;
    } catch { /* ignore invalid URL */ }
    return Boolean(String(document.getElementById('searchInput')?.value || '').trim());
}

document.addEventListener('passwordVerified', function() {
    const resultsContainer = document.getElementById('douban-results');
    const isEnabled = localStorage.getItem('doubanEnabled') === 'true';
    if (isEnabled && !hasActiveSearchEntryForDouban() && resultsContainer && !hasRealDoubanCards(resultsContainer)) {
        resultsContainer.innerHTML = '';
        updateDoubanVisibility();
    }
});

window.ADULT_RECOMMEND_TAG = ADULT_RECOMMEND_TAG;
window.refreshDoubanAdultTagState = refreshDoubanAdultTagState;

// 局部重绘标签管理列表，避免销毁整个弹窗抢焦
function renderTagManageGrid(tagsGrid) {
    if (!tagsGrid) return;
    if (typeof tagsGrid.replaceChildren === 'function') {
        tagsGrid.replaceChildren();
    } else {
        tagsGrid.innerHTML = '';
        if (Array.isArray(tagsGrid.children)) tagsGrid.children.length = 0;
    }

    const isMovie = doubanMovieTvCurrentSwitch === 'movie';
    const currentTags = isMovie ? movieTags : tvTags;

    if (currentTags.length) {
        currentTags.forEach(tag => {
            const row = document.createElement('div');
            row.className = 'bg-[#1a1a1a] text-gray-300 py-1.5 px-3 rounded text-sm font-medium flex justify-between items-center group';

            const label = document.createElement('span');
            label.textContent = tag;
            row.appendChild(label);

            if (tag !== '热门') {
                const deleteBtn = document.createElement('button');
                deleteBtn.type = 'button';
                deleteBtn.className = 'delete-tag-btn touch-visible-action text-gray-500 hover:text-red-500';
                deleteBtn.dataset.tag = tag;
                deleteBtn.title = `删除标签 ${tag}`;
                deleteBtn.setAttribute?.('aria-label', `删除标签 ${tag}`);
                deleteBtn.textContent = '✕';
                deleteBtn.addEventListener('click', function() {
                    const tagToDelete = this.dataset.tag;
                    deleteTag(tagToDelete);
                    renderTagManageGrid(tagsGrid);
                    const modal = document.getElementById('tagManageModal');
                    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
                    if (!activeEl || activeEl === this || (modal && !modal.contains?.(activeEl))) {
                        const nextFocus = tagsGrid.querySelector?.('.delete-tag-btn') || document.getElementById('newTagInput');
                        nextFocus?.focus?.();
                    }
                });
                row.appendChild(deleteBtn);
            } else {
                const requiredLabel = document.createElement('span');
                requiredLabel.className = 'touch-visible-action text-gray-500 text-xs italic';
                requiredLabel.textContent = '必需';
                row.appendChild(requiredLabel);
            }

            tagsGrid.appendChild(row);
        });
    } else {
        const emptyEl = document.createElement('div');
        emptyEl.className = 'col-span-full text-center py-4 text-gray-500';
        emptyEl.textContent = '无标签，请添加或恢复默认';
        tagsGrid.appendChild(emptyEl);
    }
}

// 显示标签管理模态框
function showTagManageModal() {
    // 确保模态框在页面上只有一个实例
    let modal = document.getElementById('tagManageModal');
    if (modal) {
        document.body.removeChild(modal);
    }
    
    // 创建模态框元素
    modal = document.createElement('div');
    modal.id = 'tagManageModal';
    modal.className = 'fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-40';
    
    // 当前使用的标签类型
    const isMovie = doubanMovieTvCurrentSwitch === 'movie';
    
    // 模态框内容
    modal.innerHTML = `
        <div class="bg-[#191919] rounded-lg p-6 max-w-md w-full max-h-[90vh] overflow-y-auto relative">
            <button id="closeTagModal" type="button" aria-label="关闭标签管理" class="absolute top-4 right-4 text-gray-400 hover:text-white text-xl">&times;</button>
            
            <h3 class="text-xl font-bold text-white mb-4">标签管理 (${isMovie ? '电影' : '电视剧'})</h3>
            
            <div class="mb-4">
                <div class="flex justify-between items-center mb-2">
                    <h4 class="text-lg font-medium text-gray-300">标签列表</h4>
                    <button id="resetTagsBtn" class="text-xs px-2 py-1 bg-gray-700 hover:bg-gray-600 text-white rounded">
                        恢复默认标签
                    </button>
                </div>
                <div class="grid grid-cols-2 sm:grid-cols-3 gap-2 mb-4" id="tagsGrid"></div>
            </div>
            
            <div class="border-t border-gray-700 pt-4">
                <h4 class="text-lg font-medium text-gray-300 mb-3">添加新标签</h4>
                <form id="addTagForm" class="flex items-center">
                    <input type="text" id="newTagInput" placeholder="输入标签名称..." aria-label="新标签名称"
                           maxlength="${MAX_DOUBAN_TAG_LENGTH}"
                           class="flex-1 bg-[#222] text-white border border-gray-700 rounded px-3 py-2 focus:outline-none focus:border-pink-500">
                    <button type="submit" class="ml-2 bg-pink-600 hover:bg-pink-700 text-white px-4 py-2 rounded">添加</button>
                </form>
                <p class="text-xs text-gray-500 mt-2">提示：标签名称不能为空，不能重复，不能包含特殊字符</p>
            </div>
        </div>
    `;

    // 使用 DOM API 渲染标签，杜绝自定义标签的存储/导入型 XSS
    const tagsGrid = modal.querySelector('#tagsGrid');
    renderTagManageGrid(tagsGrid);
    
    // 添加模态框到页面
    document.body.appendChild(modal);
    
    // 焦点放在输入框上
    setTimeout(() => {
        document.getElementById('newTagInput')?.focus();
    }, 100);

    const removeModal = () => {
        if (modal.parentNode) modal.parentNode.removeChild(modal);
    };
    
    // 添加事件监听器 - 关闭按钮
    document.getElementById('closeTagModal').addEventListener('click', removeModal);
    
    // 添加事件监听器 - 点击模态框外部关闭
    modal.addEventListener('click', function(e) {
        if (e.target === modal) {
            removeModal();
        }
    });
    
    // 添加事件监听器 - 恢复默认标签按钮
    document.getElementById('resetTagsBtn').addEventListener('click', function() {
        resetTagsToDefault();
        renderTagManageGrid(tagsGrid);
    });
    
    // 添加事件监听器 - 表单提交
    document.getElementById('addTagForm').addEventListener('submit', function(e) {
        e.preventDefault();
        const input = document.getElementById('newTagInput');
        const newTag = input.value.trim();
        
        if (addTag(newTag)) {
            input.value = '';
            renderTagManageGrid(tagsGrid);
        }
    });
}

// 添加标签
function addTag(tag) {
    const cleanTag = String(tag ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!cleanTag) {
        showToast('标签名称不能为空', 'warning');
        return false;
    }
    if (cleanTag.length > MAX_DOUBAN_TAG_LENGTH) {
        showToast(`标签名称不能超过 ${MAX_DOUBAN_TAG_LENGTH} 个字符`, 'warning');
        return false;
    }
    if (FORBIDDEN_TAG_CHARS_RE.test(cleanTag)) {
        showToast('标签名称不能包含 < > \' " ` \\ 等特殊字符', 'warning');
        return false;
    }
    const safeTag = cleanTag;

    if (safeTag === ADULT_RECOMMEND_TAG) {
        showToast('成人视频为系统标签，无需手动添加', 'info');
        return false;
    }
    
    // 确定当前使用的是电影还是电视剧标签
    const isMovie = doubanMovieTvCurrentSwitch === 'movie';
    const currentTags = isMovie ? movieTags : tvTags;
    
    // 检查是否已存在（忽略大小写）
    const exists = currentTags.some(
        existingTag => existingTag.toLowerCase() === safeTag.toLowerCase()
    );
    
    if (exists) {
        showToast('标签已存在', 'warning');
        return false;
    }
    
    // 添加到对应的标签数组
    if (isMovie) {
        movieTags.push(safeTag);
    } else {
        tvTags.push(safeTag);
    }
    
    // 保存到本地存储
    saveUserTags();
    
    // 重新渲染标签
    renderDoubanTags();
    
    showToast('标签添加成功', 'success');
    return true;
}

// 删除标签
function deleteTag(tag) {
    // 热门标签不能删除
    if (tag === '热门') {
        showToast('热门标签不能删除', 'warning');
        return;
    }
    
    // 确定当前使用的是电影还是电视剧标签
    const isMovie = doubanMovieTvCurrentSwitch === 'movie';
    const currentTags = isMovie ? movieTags : tvTags;
    
    // 寻找标签索引
    const index = currentTags.indexOf(tag);
    
    // 如果找到标签，则删除
    if (index !== -1) {
        currentTags.splice(index, 1);
        
        // 保存到本地存储
        saveUserTags();
        
        // 如果当前选中的是被删除的标签，则重置为"热门"
        if (doubanCurrentTag === tag) {
            doubanCurrentTag = '热门';
            doubanPageStart = 0;
            doubanTagTotal = 0;
            if (!isDoubanFilterMode()) {
                renderRecommend(doubanCurrentTag, doubanPageSize, doubanPageStart);
            }
        }
        
        // 重新渲染标签
        renderDoubanTags();
        
        showToast('标签删除成功', 'success');
    }
}

// 重置为默认标签
function resetTagsToDefault() {
    // 确定当前使用的是电影还是电视剧
    const isMovie = doubanMovieTvCurrentSwitch === 'movie';
    
    // 重置为默认标签
    if (isMovie) {
        movieTags = sanitizeDoubanTags(defaultMovieTags);
    } else {
        tvTags = sanitizeDoubanTags(defaultTvTags);
    }
    
    // 设置当前标签为热门
    doubanCurrentTag = '热门';
    doubanPageStart = 0;
    doubanTagTotal = 0;
    
    // 保存到本地存储
    saveUserTags();
    
    // 退出筛选模式并重新渲染标签和内容
    setDoubanFilterOpen(false);
    renderDoubanTags();
    renderRecommend(doubanCurrentTag, doubanPageSize, doubanPageStart);
    
    showToast('已恢复默认标签', 'success');
}
