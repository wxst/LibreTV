// 全局变量
// 本地设置损坏（不是 JSON 或不是数组）时回到默认值，不能让整页脚本因此中断
function readStoredArray(key, fallback) {
    if (typeof window !== 'undefined' && typeof window.SourceUtils?.readJson === 'function') {
        const value = window.SourceUtils.readJson(key, null);
        return Array.isArray(value) ? value : fallback;
    }
    try {
        const value = JSON.parse(localStorage.getItem(key) || 'null');
        return Array.isArray(value) ? value : fallback;
    } catch (error) {
        return fallback;
    }
}
let selectedAPIs = readStoredArray('selectedAPIs', [...DEFAULT_SELECTED_APIS]); // 默认选中资源
let customAPIs = readStoredArray('customAPIs', []); // 存储自定义API列表
let editingCustomApiIndex = null;

// 添加当前播放的集数索引
let currentEpisodeIndex = 0;
// 添加当前视频的所有集数
let currentEpisodes = [];
let currentEpisodeNames = [];
let currentVideoMeta = { year: '', kind: '' };
// 添加当前视频的标题
let currentVideoTitle = '';
let currentSearchResults = [];
let rawSearchResults = [];
let currentSearchGroups = [];
let currentSearchGroupsByKey = new Map();
let activeSearchRequest = 0;
let activeSearchController = null;
let activeSearchPendingSources = new Set();
let activeSearchCompletedSources = new Set();
let hasActiveSearchSnapshot = false;
let searchFilter = window.SearchFilter ? window.SearchFilter.defaultFilter() : null; // 搜索结果的类型/年份/地区筛选与排序
let lastSearchRender = { query: '', completed: 0, total: 0 };
let searchFilterBarSignature = '';
let activeMovieSourceSession = null;
let movieDetailRequestId = 0;
// 全局变量用于倒序状态
let episodesReversed = false;

// 成人内容识别：分类名里的词（伦理片、福利等）只匹配资源站的分类（type_name，不含 vod_class 这类
// 题材标签，后者常带「同性」「情色」等普通影片也有的标签）；片名只拦意思明确的词。
// 简介不参与匹配，「长大成人」「福利院」「爱情色香味」这类正常片名与简介不能被误拦。
const YELLOW_CATEGORY_KEYWORDS = [
    '伦理', '福利', '里番', '写真', '情色', '成人', '色情', '同性', '国产传媒', '网红主播', '美女主播',
    '主播', '国产自拍', '无码', '有码', '制服诱惑', '萝莉少女', '黑丝诱惑', '门事件', '抖阴', '麻豆',
    'swag', 'cosplay', '热舞', '女优', '丝袜', '自拍', '偷拍', '三级', '理论片'
];
const YELLOW_TITLE_KEYWORDS = [
    '无码', '有码', '女优', '做爱', '性交', '口交', '约炮', '自慰', '裸聊', '爆乳', '巨乳', '麻豆',
    '抖阴', '国产自拍', '无码流出', '色情片', '情色片', '福利视频', '福利片', '伦理片', '三级片', '美女主播', '私拍'
];

function isYellowContentFilterEnabled() {
    return typeof isYellowFilterEnabled === 'function'
        ? isYellowFilterEnabled()
        : localStorage.getItem('yellowFilterEnabled') !== 'false';
}

function isAdultSourceId(apiId) {
    if (!apiId) return false;
    if (apiId.startsWith('custom_')) {
        const idx = apiId.replace('custom_', '');
        const customApi = typeof getCustomApiInfo === 'function'
            ? getCustomApiInfo(idx)
            : customAPIs[parseInt(idx, 10)] || null;
        return Boolean(customApi?.isAdult);
    }
    return Boolean(API_SITES[apiId]?.adult);
}

function getSearchableApiIds(apiIds = selectedAPIs) {
    const ids = Array.from(apiIds || []);
    if (!isYellowContentFilterEnabled()) return ids;
    return ids.filter(apiId => !isAdultSourceId(apiId));
}

function getSelectedAdultApiIds(apiIds = selectedAPIs) {
    return Array.from(apiIds || []).filter(apiId => isAdultSourceId(apiId));
}

function shouldShowAdultRecommendTag() {
    return !isYellowContentFilterEnabled() && getSelectedAdultApiIds().length > 0;
}

function normalizeFilterText(value) {
    return String(value || '').toLowerCase();
}

function matchesYellowContent(item) {
    if (isAdultSourceId(item?.source_code)) return true;

    const category = normalizeFilterText(item?.type_name);
    if (YELLOW_CATEGORY_KEYWORDS.some(keyword => category.includes(keyword))) return true;

    const title = [item?.vod_name, item?.vod_sub, item?.vod_en, item?.title, item?.name]
        .map(normalizeFilterText).join(' ');
    return YELLOW_TITLE_KEYWORDS.some(keyword => title.includes(keyword));
}

function sortSearchResultsStably(results) {
    // 先按片名、来源排好，保证分组和组内来源顺序稳定；展示顺序由 SearchFilter 的排序决定
    return [...(Array.isArray(results) ? results : [])].sort((a, b) =>
        (a.vod_name || '').localeCompare(b.vod_name || '') ||
        (a.source_name || '').localeCompare(b.source_name || '')
    );
}

function filterYellowContentResults(results) {
    const list = Array.isArray(results) ? results : [];
    if (!isYellowContentFilterEnabled()) return list;
    return list.filter(item => !matchesYellowContent(item));
}

function getResultTypeLabel(item) {
    if (matchesYellowContent(item)) return '成人视频';
    return String(item?.type_name || '').trim();
}

function getResultTypeLabelClass(item) {
    if (matchesYellowContent(item)) {
        return 'bg-opacity-20 bg-pink-500 text-pink-300';
    }
    return 'bg-opacity-20 bg-blue-500 text-blue-300';
}

function getAvailableDefaultApiIds() {
    return DEFAULT_SELECTED_APIS.filter(apiId => API_SITES[apiId]);
}

function initializeDefaultSettings() {
    const defaultApiIds = getAvailableDefaultApiIds();

    if (!localStorage.getItem('hasInitializedDefaults')) {
        selectedAPIs = [...defaultApiIds];
        localStorage.setItem('selectedAPIs', JSON.stringify(selectedAPIs));

        localStorage.setItem('yellowFilterEnabled', 'true');
        localStorage.setItem(PLAYER_CONFIG.adFilteringStorage, 'true');
        localStorage.setItem('doubanEnabled', 'true');
        localStorage.setItem('hasInitializedDefaults', 'true');
        localStorage.setItem(DEFAULT_API_MIGRATION_KEY, DEFAULT_API_MIGRATION_VERSION);
        return;
    }

    if (localStorage.getItem(DEFAULT_API_MIGRATION_KEY) === DEFAULT_API_MIGRATION_VERSION) {
        return;
    }

    let changed = false;
    // 已下线的内置源（例如关闭了关键词搜索的站）从选择里去掉；自定义源保留
    const stillAvailable = selectedAPIs.filter(apiId => apiId.startsWith('custom_') || API_SITES[apiId]);
    if (stillAvailable.length !== selectedAPIs.length) {
        selectedAPIs = stillAvailable;
        changed = true;
    }
    // 用过一键优选的用户，已经按自己的网络选好了源，不再把默认源加回去
    const optimized = Boolean(localStorage.getItem('sourceBenchmarkV1'));
    defaultApiIds.forEach(apiId => {
        if (!optimized && !selectedAPIs.includes(apiId)) {
            selectedAPIs.push(apiId);
            changed = true;
        }
    });

    if (changed) {
        localStorage.setItem('selectedAPIs', JSON.stringify(selectedAPIs));
    }
    localStorage.setItem(DEFAULT_API_MIGRATION_KEY, DEFAULT_API_MIGRATION_VERSION);
}

// 页面初始化
document.addEventListener('DOMContentLoaded', function () {
    initializeDefaultSettings();

    // 初始化API复选框
    initAPICheckboxes();

    // 初始化自定义API列表
    renderCustomAPIsList();

    // 初始化显示选中的API数量
    updateSelectedApiCount();

    // 渲染搜索历史
    renderSearchHistory();

    // 设置黄色内容过滤器开关初始状态
    const yellowFilterToggle = document.getElementById('yellowFilterToggle');
    if (yellowFilterToggle) {
        yellowFilterToggle.checked = isYellowContentFilterEnabled();
    }

    // 设置广告过滤开关初始状态
    const adFilterToggle = document.getElementById('adFilterToggle');
    if (adFilterToggle) {
        adFilterToggle.checked = localStorage.getItem(PLAYER_CONFIG.adFilteringStorage) !== 'false'; // 默认为true
    }

    // 设置事件监听器
    setupEventListeners();

    // 初始检查成人API选中状态
    setTimeout(checkAdultAPIsSelected, 100);
});

// 初始化API复选框
function initAPICheckboxes() {
    const container = document.getElementById('apiCheckboxes');
    container.innerHTML = '';

    // 添加普通API组标题
    const normaldiv = document.createElement('div');
    normaldiv.id = 'normaldiv';
    normaldiv.className = 'grid grid-cols-2 gap-2';
    const normalTitle = document.createElement('div');
    normalTitle.className = 'api-group-title';
    normalTitle.textContent = '普通资源';
    normaldiv.appendChild(normalTitle);

    // 创建普通API源的复选框：按质量排序（一键优选测得的速度 + 每日体检的健康度），好的在前
    sortedApiKeys().forEach(apiKey => {
        const api = API_SITES[apiKey];
        if (api.adult) return; // 跳过成人内容API，稍后添加

        const checked = selectedAPIs.includes(apiKey);

        const checkbox = document.createElement('div');
        checkbox.className = 'flex items-center min-w-0';
        // 同一家的镜像站标“同源”：内容相同，选一个即可
        const mirrors = api.family
            ? Object.keys(API_SITES).filter(key => key !== apiKey && API_SITES[key].family === api.family).map(key => API_SITES[key].name)
            : [];
        checkbox.innerHTML = `
            <input type="checkbox" id="api_${apiKey}" 
                   class="form-checkbox h-3 w-3 text-blue-600 bg-[#222] border border-[#333]" 
                   ${checked ? 'checked' : ''} 
                   data-api="${apiKey}">
            <label for="api_${apiKey}" class="ml-1 text-xs text-gray-400 truncate">${escapeHtmlAttr(api.name)}</label>
            ${mirrors.length ? `<span class="api-mirror-tag" title="${escapeHtmlAttr(`与${mirrors.join('、')}内容相同（同一家的镜像站），选一个即可，其余可作备用`)}">同源</span>` : ''}
            ${apiSpeedTag(apiKey)}
            <span class="api-health-dot" data-health-for="${apiKey}" aria-hidden="true"></span>
        `;
        normaldiv.appendChild(checkbox);

        // 添加事件监听器
        checkbox.querySelector('input').addEventListener('change', function () {
            updateSelectedAPIs();
            checkAdultAPIsSelected();
        });
    });
    container.appendChild(normaldiv);

    // 添加成人API列表
    addAdultAPI();

    // 初始检查成人内容状态
    checkAdultAPIsSelected();
    window.SourceAutopilot?.renderHealthDots();
}

// 资源站按质量排序：测得的速度为主，再看每日体检；没有测过的保持原来的顺序
function sortedApiKeys() {
    const keys = Object.keys(API_SITES);
    const quality = window.SourceBenchmark?.qualityOf;
    if (typeof quality !== 'function') return keys;
    return keys.map((key, index) => ({ key, index, value: quality(key) }))
        .sort((a, b) => b.value - a.value || a.index - b.index)
        .map(item => item.key);
}

function apiSpeedTag(apiKey) {
    const kbps = window.SourceBenchmark?.speedOf?.(apiKey) || 0;
    if (!kbps) return '';
    const text = kbps >= 1024 ? `${(kbps / 1024).toFixed(1)}M/s` : `${kbps}K/s`;
    return `<span class="api-speed-tag" title="最近一次一键优选测得的视频下载速度">${text}</span>`;
}

// 一键优选等模块用：整体替换已选的资源站并刷新设置里的勾选
function setSelectedApiIds(ids) {
    selectedAPIs = [...new Set(Array.from(ids || []))];
    localStorage.setItem('selectedAPIs', JSON.stringify(selectedAPIs));
    if (document.getElementById('apiCheckboxes')) {
        initAPICheckboxes();
    }
    renderCustomAPIsList();
    updateSelectedApiCount();
    if (typeof window.refreshDoubanAdultTagState === 'function') {
        window.refreshDoubanAdultTagState();
    }
}
window.setSelectedApiIds = setSelectedApiIds;

// 添加成人API列表
function addAdultAPI() {
    // 仅在允许且关闭黄色过滤时添加成人API组
    if (!HIDE_BUILTIN_ADULT_APIS && !isYellowContentFilterEnabled()) {
        const container = document.getElementById('apiCheckboxes');

        // 添加成人API组标题
        const adultdiv = document.createElement('div');
        adultdiv.id = 'adultdiv';
        adultdiv.className = 'grid grid-cols-2 gap-2';
        const adultTitle = document.createElement('div');
        adultTitle.className = 'api-group-title adult';
        adultTitle.innerHTML = `黄色资源采集站 <span class="adult-warning">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
            </svg>
        </span>`;
        adultdiv.appendChild(adultTitle);

        // 创建成人API源的复选框
        sortedApiKeys().forEach(apiKey => {
            const api = API_SITES[apiKey];
            if (!api.adult) return; // 仅添加成人内容API

            const checked = selectedAPIs.includes(apiKey);

            const checkbox = document.createElement('div');
            checkbox.className = 'flex items-center';
            checkbox.innerHTML = `
                <input type="checkbox" id="api_${apiKey}" 
                       class="form-checkbox h-3 w-3 text-blue-600 bg-[#222] border border-[#333] api-adult" 
                       ${checked ? 'checked' : ''} 
                       data-api="${apiKey}">
                <label for="api_${apiKey}" class="ml-1 text-xs text-pink-400 truncate">${escapeHtmlAttr(api.name || '')}</label>
            `;
            adultdiv.appendChild(checkbox);

            // 添加事件监听器
            checkbox.querySelector('input').addEventListener('change', function () {
                updateSelectedAPIs();
                checkAdultAPIsSelected();
            });
        });
        container.appendChild(adultdiv);
    }
}

// 检查是否有成人API被选中
function checkAdultAPIsSelected() {
    // 查找所有内置成人API复选框
    const adultBuiltinCheckboxes = document.querySelectorAll('#apiCheckboxes .api-adult:checked');

    // 查找所有自定义成人API复选框
    const customApiCheckboxes = document.querySelectorAll('#customApisList .api-adult:checked');

    const hasAdultSelected = adultBuiltinCheckboxes.length > 0
        || customApiCheckboxes.length > 0
        || getSelectedAdultApiIds(selectedAPIs).length > 0;

    const yellowFilterToggle = document.getElementById('yellowFilterToggle');
    if (!yellowFilterToggle) return;
    const yellowFilterContainer = yellowFilterToggle.closest('div').parentNode;
    const filterDescription = yellowFilterContainer.querySelector('p.filter-description');
    yellowFilterToggle.disabled = false;

    if (hasAdultSelected && yellowFilterToggle.checked) {
        if (filterDescription) {
            filterDescription.innerHTML = '<strong class="text-pink-300">已启用过滤，搜索时会跳过黄色资源站</strong>';
        }
    } else if (hasAdultSelected) {
        if (filterDescription) {
            filterDescription.innerHTML = '<strong class="text-pink-300">关闭过滤后会搜索已选黄色资源站</strong>';
        }
    } else {
        if (filterDescription) {
            filterDescription.innerHTML = '过滤"伦理片"等黄色内容';
        }
    }
}

// 渲染自定义API列表
function renderCustomAPIsList() {
    const container = document.getElementById('customApisList');
    if (!container) return;

    if (customAPIs.length === 0) {
        container.innerHTML = '<p class="text-xs text-gray-500 text-center my-2">未添加自定义API</p>';
        return;
    }

    container.innerHTML = '';
    customAPIs.forEach((api, index) => {
        const apiItem = document.createElement('div');
        apiItem.className = 'flex items-center justify-between p-1 mb-1 bg-[#222] rounded';
        const textColorClass = api.isAdult ? 'text-pink-400' : 'text-white';
        const adultTag = api.isAdult ? '<span class="text-xs text-pink-400 mr-1">(18+)</span>' : '';
        // 新增 detail 地址显示
        const detailLine = api.detail ? `<div class="text-xs text-gray-400 truncate">detail: ${escapeHtmlAttr(api.detail)}</div>` : '';
        apiItem.innerHTML = `
            <div class="flex items-center flex-1 min-w-0">
                <input type="checkbox" id="custom_api_${index}" 
                       class="form-checkbox h-3 w-3 text-blue-600 mr-1 ${api.isAdult ? 'api-adult' : ''}" 
                       ${selectedAPIs.includes('custom_' + index) ? 'checked' : ''} 
                       data-custom-index="${index}">
                <div class="flex-1 min-w-0">
                    <div class="text-xs font-medium ${textColorClass} truncate">
                        ${adultTag}${escapeHtmlAttr(api.name || '')}
                    </div>
                    <div class="text-xs text-gray-500 truncate">${escapeHtmlAttr(api.url || '')}</div>
                    ${detailLine}
                </div>
            </div>
            <div class="flex items-center">
                <button type="button" class="text-blue-500 hover:text-blue-700 text-xs px-1" aria-label="编辑自定义API ${escapeHtmlAttr(api.name || '')}" onclick="editCustomApi(${index})">✎</button>
                <button type="button" class="text-red-500 hover:text-red-700 text-xs px-1" aria-label="删除自定义API ${escapeHtmlAttr(api.name || '')}" onclick="removeCustomApi(${index})">✕</button>
            </div>
        `;
        container.appendChild(apiItem);
        apiItem.querySelector('input').addEventListener('change', function () {
            updateSelectedAPIs();
            checkAdultAPIsSelected();
        });
    });
}

function resetCustomApiFormFields() {
    const nameInput = document.getElementById('customApiName');
    const urlInput = document.getElementById('customApiUrl');
    const detailInput = document.getElementById('customApiDetail');
    const isAdultInput = document.getElementById('customApiIsAdult');
    if (nameInput) nameInput.value = '';
    if (urlInput) urlInput.value = '';
    if (detailInput) detailInput.value = '';
    if (isAdultInput) isAdultInput.checked = false;
}

function renderCustomApiFormButtons(isEditing = false) {
    const form = document.getElementById('addCustomApiForm');
    const buttonContainer = form?.querySelector?.('#customApiFormActions') || form?.querySelector?.('div:last-child');
    if (!buttonContainer) return;
    const primaryLabel = isEditing ? '更新' : '添加';
    const cancelHandler = isEditing ? 'cancelEditCustomApi()' : 'cancelAddCustomApi()';
    buttonContainer.innerHTML = `
        <button onclick="submitCustomApiForm()" class="bg-blue-600 hover:bg-blue-700 text-white px-3 py-1 rounded text-xs">${primaryLabel}</button>
        <button onclick="${cancelHandler}" class="bg-[#444] hover:bg-[#555] text-white px-3 py-1 rounded text-xs">取消</button>
    `;
}

function bindCustomApiFormEnterSubmit() {
    for (const id of ['customApiName', 'customApiUrl', 'customApiDetail']) {
        const input = document.getElementById(id);
        if (!input || !input.addEventListener) continue;
        if (input.dataset?.enterBound === 'true') continue;
        if (!input.dataset) input.dataset = {};
        input.dataset.enterBound = 'true';
        input.addEventListener('keydown', event => {
            if (event.key === 'Enter' && !event.isComposing) {
                event.preventDefault?.();
                submitCustomApiForm();
            }
        });
    }
}

function revealCustomApiForm(form) {
    if (!form) return;
    form.classList.remove('hidden');
    bindCustomApiFormEnterSubmit();
    form.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    const nameInput = document.getElementById('customApiName');
    nameInput?.focus?.();
}

function submitCustomApiForm() {
    return saveCustomApi(editingCustomApiIndex);
}

// 编辑自定义API
function editCustomApi(index) {
    if (index < 0 || index >= customAPIs.length) return;
    editingCustomApiIndex = index;
    const api = customAPIs[index];
    const nameInput = document.getElementById('customApiName');
    const urlInput = document.getElementById('customApiUrl');
    const detailInput = document.getElementById('customApiDetail');
    const isAdultInput = document.getElementById('customApiIsAdult');
    if (nameInput) nameInput.value = api.name;
    if (urlInput) urlInput.value = api.url;
    if (detailInput) detailInput.value = api.detail || '';
    if (isAdultInput) isAdultInput.checked = api.isAdult || false;
    const form = document.getElementById('addCustomApiForm');
    if (form) {
        renderCustomApiFormButtons(true);
        revealCustomApiForm(form);
    }
}

// 合并新增与编辑自定义API的校验、保存与状态重置逻辑
function saveCustomApi(index = null) {
    const isEditing = index !== null && index !== undefined;
    if (isEditing && (index < 0 || index >= customAPIs.length)) return;
    const nameInput = document.getElementById('customApiName');
    const urlInput = document.getElementById('customApiUrl');
    const detailInput = document.getElementById('customApiDetail');
    const isAdultInput = document.getElementById('customApiIsAdult');
    const name = nameInput.value.trim();
    let url = urlInput.value.trim();
    let detail = detailInput ? detailInput.value.trim() : '';
    const isAdult = isAdultInput ? isAdultInput.checked : false;
    if (!name || !url) {
        showToast('请输入API名称和链接', 'warning');
        return;
    }
    if (!/^https?:\/\/.+/.test(url)) {
        showToast('API链接格式不正确，需以http://或https://开头', 'warning');
        return;
    }
    if (detail && !/^https?:\/\/.+/.test(detail)) {
        showToast('详情页链接格式不正确，需以http://或https://开头', 'warning');
        return;
    }
    url = url.replace(/\/+$/, '');
    detail = detail.replace(/\/+$/, '');
    const previous = isEditing ? customAPIs[index] : null;
    const entry = { name, url, detail, isAdult };
    if (isEditing) {
        customAPIs[index] = entry;
    } else {
        customAPIs.push(entry);
    }
    localStorage.setItem('customAPIs', JSON.stringify(customAPIs));
    if (!isEditing) {
        selectedAPIs.push('custom_' + (customAPIs.length - 1));
        localStorage.setItem('selectedAPIs', JSON.stringify(selectedAPIs));
    } else if (previous && (previous.url !== entry.url || (previous.detail || '') !== (entry.detail || ''))) {
        clearCustomSourceCaches('custom_' + index);
    }
    renderCustomAPIsList();
    updateSelectedApiCount();
    checkAdultAPIsSelected();
    window.refreshDoubanAdultTagState?.();
    editingCustomApiIndex = null;
    restoreAddCustomApiButtons();
    resetCustomApiFormFields();
    document.getElementById('addCustomApiForm')?.classList.add('hidden');
    showToast((isEditing ? '已更新自定义API: ' : '已添加自定义API: ') + name, 'success');
}

// 更新自定义API（保留全局函数名兼容）
function updateCustomApi(index = editingCustomApiIndex) {
    return saveCustomApi(index);
}

// 取消编辑自定义API
function cancelEditCustomApi() {
    editingCustomApiIndex = null;
    resetCustomApiFormFields();

    // 隐藏表单
    document.getElementById('addCustomApiForm')?.classList.add('hidden');

    // 恢复添加按钮
    restoreAddCustomApiButtons();
}

// 恢复自定义API添加按钮
function restoreAddCustomApiButtons() {
    renderCustomApiFormButtons(false);
}

// 更新选中的API列表
function updateSelectedAPIs({ preserveHiddenAdult = true } = {}) {
    // 获取当前已渲染的内置API复选框
    const allBuiltInCheckboxes = Array.from(document.querySelectorAll('#apiCheckboxes input'));
    const renderedBuiltInIds = new Set(allBuiltInCheckboxes.map(input => input.dataset.api).filter(Boolean));
    const builtInApis = allBuiltInCheckboxes
        .filter(input => input.checked)
        .map(input => input.dataset.api)
        .filter(Boolean);

    // 黄色过滤开启时 #adultdiv 可能尚未渲染；默认显式保留未渲染的内置成人源 ID，
    // 但在「全不选」或「全选普通资源」等明确批量重置时一并清除以保持前后行为一致
    const hiddenAdultBuiltInApis = preserveHiddenAdult
        ? Array.from(selectedAPIs || []).filter(apiId =>
            !apiId.startsWith('custom_') &&
            isAdultSourceId(apiId) &&
            !renderedBuiltInIds.has(apiId)
        )
        : [];

    // 获取选中的自定义API
    const customApiCheckboxes = document.querySelectorAll('#customApisList input:checked');
    const customApiIndices = Array.from(customApiCheckboxes).map(input => 'custom_' + input.dataset.customIndex);

    // 合并内置和自定义API（去重）
    selectedAPIs = [...new Set([...builtInApis, ...hiddenAdultBuiltInApis, ...customApiIndices])];

    // 保存到localStorage
    localStorage.setItem('selectedAPIs', JSON.stringify(selectedAPIs));

    // 更新显示选中的API数量
    updateSelectedApiCount();

    if (typeof window.refreshDoubanAdultTagState === 'function') {
        window.refreshDoubanAdultTagState();
    }
}

// 更新选中的API数量显示
function updateSelectedApiCount() {
    const countEl = document.getElementById('selectedApiCount');
    if (!countEl) return;
    const totalCount = selectedAPIs.length;
    if (isYellowContentFilterEnabled()) {
        const activeCount = getSearchableApiIds(selectedAPIs).length;
        const hiddenCount = totalCount - activeCount;
        if (hiddenCount > 0) {
            countEl.textContent = `${activeCount}（已过滤 ${hiddenCount} 个黄色源）`;
            return;
        }
    }
    countEl.textContent = totalCount;
}

// 全选或取消全选API
function selectAllAPIs(selectAll = true, excludeAdult = false) {
    const checkboxes = document.querySelectorAll('#apiCheckboxes input[type="checkbox"]');
    const skipAdult = selectAll && (excludeAdult || isYellowContentFilterEnabled());

    checkboxes.forEach(checkbox => {
        if (skipAdult && checkbox.classList.contains('api-adult')) {
            if (excludeAdult) checkbox.checked = false;
            return;
        }
        checkbox.checked = selectAll;
    });

    if (!selectAll) {
        const customCheckboxes = document.querySelectorAll('#customApisList input[type="checkbox"]');
        customCheckboxes.forEach(checkbox => {
            checkbox.checked = false;
        });
    }

    updateSelectedAPIs({ preserveHiddenAdult: Boolean(selectAll && !excludeAdult) });
    if (!selectAll && selectedAPIs.some(id => id.startsWith('custom_'))) {
        selectedAPIs = selectedAPIs.filter(id => !id.startsWith('custom_'));
        localStorage.setItem('selectedAPIs', JSON.stringify(selectedAPIs));
        updateSelectedApiCount();
    }
    checkAdultAPIsSelected();
}

// 显示添加自定义API表单
function showAddCustomApiForm() {
    editingCustomApiIndex = null;
    resetCustomApiFormFields();
    restoreAddCustomApiButtons();
    const form = document.getElementById('addCustomApiForm');
    if (form) {
        revealCustomApiForm(form);
    }
}

// 取消添加自定义API - 修改函数来重用恢复按钮逻辑
function cancelAddCustomApi() {
    editingCustomApiIndex = null;
    const form = document.getElementById('addCustomApiForm');
    if (form) {
        form.classList.add('hidden');
        resetCustomApiFormFields();

        // 确保按钮是添加按钮
        restoreAddCustomApiButtons();
    }
}

// 添加自定义API（保留全局函数名兼容）
function addCustomApi() {
    return saveCustomApi(null);
}

function remapCustomSourceId(id, removedIndex) {
    if (typeof id !== 'string' || !id.startsWith('custom_')) return id;
    const rawIndex = id.slice(7);
    if (!/^\d+$/.test(rawIndex)) return id;
    const currentIndex = Number(rawIndex);
    if (currentIndex === removedIndex) return null;
    return currentIndex > removedIndex ? 'custom_' + (currentIndex - 1) : id;
}

function remapCustomSourceMap(rawObj, removedIndex) {
    if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) return rawObj;
    const next = {};
    let changed = false;
    for (const [key, value] of Object.entries(rawObj)) {
        const mapped = remapCustomSourceId(key, removedIndex);
        if (mapped === null) {
            changed = true;
            continue;
        }
        if (mapped !== key) changed = true;
        next[mapped] = value;
    }
    return changed ? next : rawObj;
}

function remapCustomSourceList(list, removedIndex) {
    if (!Array.isArray(list)) return { list, changed: false };
    const next = [];
    let changed = false;
    for (const id of list) {
        const mapped = remapCustomSourceId(id, removedIndex);
        if (mapped === null) {
            changed = true;
            continue;
        }
        if (mapped !== id) changed = true;
        next.push(mapped);
    }
    return { list: next, changed };
}

function summarizeHealthSources(sources) {
    const list = (Array.isArray(sources) ? sources : []).filter(item => item && typeof item === 'object');
    const total = list.length;
    const ok = list.filter(item => item.status === 'ok').length;
    const degraded = list.filter(item => item.status === 'degraded').length;
    const failed = list.filter(item => item.status === 'failed').length;
    const successRate = total ? Math.round(list.reduce((sum, item) => sum + (Number(item.successRate) || 0), 0) / total) : 0;
    return { total, ok, degraded, failed, successRate };
}

function invalidateSourceAvailabilityCustomCache(targetId = '') {
    if (typeof window !== 'undefined' && typeof window.SourceAvailability?.invalidateCustomSources === 'function') {
        window.SourceAvailability.invalidateCustomSources(targetId);
        return;
    }
    if (typeof window !== 'undefined') window.SourceAvailability?.clearQueue?.();
    const raw = localStorage.getItem('sourceAvailabilityV1');
    if (!raw) return;
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        const matcher = targetId
            ? sig => sig.split(',').includes(targetId)
            : sig => /(?:^|,)custom_\d+(?:,|$)/.test(sig);
        let changed = false;
        for (const key of Object.keys(parsed)) {
            const sep = key.lastIndexOf('|');
            const signature = sep >= 0 ? key.slice(sep + 1) : '';
            if (matcher(signature)) {
                delete parsed[key];
                changed = true;
            }
        }
        if (changed) localStorage.setItem('sourceAvailabilityV1', JSON.stringify(parsed));
    } catch { /* ignore corrupt storage */ }
}

function updateJsonStorageEntry(key, mutator) {
    const raw = localStorage.getItem(key);
    if (!raw) return;
    try {
        const parsed = JSON.parse(raw);
        const result = mutator(parsed);
        if (result === true) {
            localStorage.setItem(key, JSON.stringify(parsed));
        } else if (result !== false && result !== undefined && result !== parsed) {
            localStorage.setItem(key, JSON.stringify(result));
        }
    } catch { /* ignore corrupt storage */ }
}

function clearCustomSourceCaches(sourceId) {
    if (!sourceId) return;
    for (const key of ['sourceHealthHistoryV1', 'sourcePlaybackQualityV1', 'sourceSpeedCache']) {
        updateJsonStorageEntry(key, parsed => {
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.prototype.hasOwnProperty.call(parsed, sourceId)) {
                delete parsed[sourceId];
                return true;
            }
            return false;
        });
    }
    updateJsonStorageEntry('sourceHealthReport', report => {
        if (!report || typeof report !== 'object') return false;
        let changed = false;
        if (Array.isArray(report.sources)) {
            const nextSources = report.sources.filter(item => !(item && typeof item === 'object' && item.id === sourceId));
            if (nextSources.length !== report.sources.length) {
                report.sources = nextSources;
                report.summary = summarizeHealthSources(nextSources);
                changed = true;
            }
        }
        for (const listKey of ['failedSourceIds', 'disabledSourceIds']) {
            if (Array.isArray(report[listKey])) {
                const nextList = report[listKey].filter(id => id !== sourceId);
                if (nextList.length !== report[listKey].length) {
                    report[listKey] = nextList;
                    changed = true;
                }
            }
        }
        return changed;
    });
    updateJsonStorageEntry('sourceAutopilotV1', auto => {
        if (!auto || typeof auto !== 'object') return false;
        let changed = false;
        for (const mapKey of ['kept', 'dismissed', 'disabled']) {
            if (auto[mapKey] && typeof auto[mapKey] === 'object' && Object.prototype.hasOwnProperty.call(auto[mapKey], sourceId)) {
                delete auto[mapKey][sourceId];
                changed = true;
            }
        }
        if (Array.isArray(auto.suggestions)) {
            const nextSug = auto.suggestions.filter(id => id !== sourceId);
            if (nextSug.length !== auto.suggestions.length) {
                auto.suggestions = nextSug;
                changed = true;
            }
        }
        return changed;
    });
    updateJsonStorageEntry('sourceBenchmarkV1', bench => {
        if (bench && typeof bench === 'object' && bench.results && typeof bench.results === 'object'
            && Object.prototype.hasOwnProperty.call(bench.results, sourceId)) {
            delete bench.results[sourceId];
            return true;
        }
        return false;
    });
    invalidateSourceAvailabilityCustomCache(sourceId);
}

function remapCustomSourceStorage(removedIndex) {
    invalidateSourceAvailabilityCustomCache();
    for (const key of ['sourceHealthHistoryV1', 'sourcePlaybackQualityV1', 'sourceSpeedCache']) {
        updateJsonStorageEntry(key, parsed => remapCustomSourceMap(parsed, removedIndex));
    }

    updateJsonStorageEntry('sourceHealthReport', report => {
        if (!report || typeof report !== 'object') return false;
        let changed = false;
        if (Array.isArray(report.sources)) {
            const nextSources = [];
            for (const item of report.sources) {
                if (!item || typeof item !== 'object') { nextSources.push(item); continue; }
                const mapped = remapCustomSourceId(item.id, removedIndex);
                if (mapped === null) { changed = true; continue; }
                if (mapped !== item.id) { changed = true; nextSources.push({ ...item, id: mapped }); }
                else nextSources.push(item);
            }
            report.sources = nextSources;
        }
        for (const listKey of ['failedSourceIds', 'disabledSourceIds']) {
            const res = remapCustomSourceList(report[listKey], removedIndex);
            if (res.changed) { report[listKey] = res.list; changed = true; }
        }
        if (changed && Array.isArray(report.sources)) {
            report.summary = summarizeHealthSources(report.sources);
        }
        return changed;
    });

    updateJsonStorageEntry('sourceAutopilotV1', auto => {
        if (!auto || typeof auto !== 'object') return false;
        let changed = false;
        for (const mapKey of ['kept', 'dismissed', 'disabled']) {
            if (auto[mapKey] && typeof auto[mapKey] === 'object') {
                const nextMap = remapCustomSourceMap(auto[mapKey], removedIndex);
                if (nextMap !== auto[mapKey]) { auto[mapKey] = nextMap; changed = true; }
            }
        }
        if (auto.disabled && typeof auto.disabled === 'object' && !Array.isArray(auto.disabled)) {
            for (const [key, info] of Object.entries(auto.disabled)) {
                if (info && typeof info === 'object' && typeof info.replacement === 'string' && info.replacement.startsWith('custom_')) {
                    const mappedReplacement = remapCustomSourceId(info.replacement, removedIndex);
                    if (mappedReplacement !== info.replacement) {
                        auto.disabled[key] = { ...info, replacement: mappedReplacement || '' };
                        changed = true;
                    }
                }
            }
        }
        const sug = remapCustomSourceList(auto.suggestions, removedIndex);
        if (sug.changed) { auto.suggestions = sug.list; changed = true; }
        return changed;
    });

    updateJsonStorageEntry('sourceBenchmarkV1', bench => {
        if (!bench || typeof bench !== 'object') return false;
        let changed = false;
        if (bench.results && typeof bench.results === 'object') {
            const nextResults = remapCustomSourceMap(bench.results, removedIndex);
            if (nextResults !== bench.results) { bench.results = nextResults; changed = true; }
        }
        if (bench.undo && Array.isArray(bench.undo.selected)) {
            const sel = remapCustomSourceList(bench.undo.selected, removedIndex);
            if (sel.changed) { bench.undo.selected = sel.list; changed = true; }
        }
        return changed;
    });

    updateJsonStorageEntry('viewingHistory', history => {
        if (!Array.isArray(history)) return false;
        let changed = false;
        const nextHistory = [];
        for (const item of history) {
            if (!item || typeof item !== 'object') { nextHistory.push(item); continue; }
            const mappedSourceName = remapCustomSourceId(item.sourceName, removedIndex);
            const mappedSourceCode = remapCustomSourceId(item.sourceCode, removedIndex);
            if (mappedSourceName === null || mappedSourceCode === null) {
                changed = true;
                continue;
            }
            let nextItem = item;
            if (mappedSourceName !== item.sourceName || mappedSourceCode !== item.sourceCode) {
                changed = true;
                nextItem = { ...nextItem };
                if (mappedSourceName !== item.sourceName) nextItem.sourceName = mappedSourceName;
                if (mappedSourceCode !== item.sourceCode) nextItem.sourceCode = mappedSourceCode;
            }
            if (typeof nextItem.showIdentifier === 'string' && nextItem.showIdentifier.startsWith('custom_')) {
                const match = nextItem.showIdentifier.match(/^(custom_\d+)(_.*)?$/);
                if (match) {
                    const mappedPrefix = remapCustomSourceId(match[1], removedIndex);
                    if (mappedPrefix === null) {
                        changed = true;
                        continue;
                    }
                    if (mappedPrefix !== match[1]) {
                        changed = true;
                        nextItem = { ...nextItem, showIdentifier: `${mappedPrefix}${match[2] || ''}` };
                    }
                }
            }
            if (typeof nextItem.url === 'string' && /(?:[?&](?:source|source_code)=custom_\d+(?=&|#|$))/.test(nextItem.url)) {
                let deletedViaUrl = false;
                const nextUrl = nextItem.url.replace(/([?&](?:source|source_code)=)(custom_\d+)(?=&|#|$)/g, (full, prefix, cid) => {
                    const mappedUrlId = remapCustomSourceId(cid, removedIndex);
                    if (mappedUrlId === null) {
                        deletedViaUrl = true;
                        return full;
                    }
                    return `${prefix}${mappedUrlId}`;
                });
                if (deletedViaUrl) {
                    changed = true;
                    continue;
                }
                if (nextUrl !== nextItem.url) {
                    changed = true;
                    nextItem = { ...nextItem, url: nextUrl };
                }
            }
            nextHistory.push(nextItem);
        }
        return changed ? nextHistory : false;
    });

    updateJsonStorageEntry('watchLaterV1', later => {
        if (!Array.isArray(later)) return false;
        let changed = false;
        const nextLater = later.map(item => {
            if (!item || typeof item !== 'object' || typeof item.source !== 'string' || !item.source.startsWith('custom_')) return item;
            const mapped = remapCustomSourceId(item.source, removedIndex);
            if (mapped === null) {
                changed = true;
                return { ...item, source: '', id: '' };
            }
            if (mapped !== item.source) {
                changed = true;
                return { ...item, source: mapped };
            }
            return item;
        });
        return changed ? nextLater : false;
    });
}

// 移除自定义API
function removeCustomApi(index) {
    if (index < 0 || index >= customAPIs.length) return;

    const apiName = customAPIs[index].name;

    // 从列表中移除API
    customAPIs.splice(index, 1);
    localStorage.setItem('customAPIs', JSON.stringify(customAPIs));

    // 从选中列表中移除此API并重映射后续 custom_k 索引
    selectedAPIs = remapCustomSourceList(selectedAPIs, index).list;

    // 同步清理/重映射健康历史、播放历史、测速缓存与稍后看里的 custom_k 索引
    remapCustomSourceStorage(index);

    if (editingCustomApiIndex !== null) {
        if (editingCustomApiIndex === index) {
            cancelEditCustomApi();
        } else if (editingCustomApiIndex > index) {
            editingCustomApiIndex -= 1;
        }
    }

    localStorage.setItem('selectedAPIs', JSON.stringify(selectedAPIs));

    // 重新渲染自定义API列表
    renderCustomAPIsList();

    // 更新选中的API数量
    updateSelectedApiCount();

    // 重新检查成人API选中状态
    checkAdultAPIsSelected();
    window.refreshDoubanAdultTagState?.();

    showToast('已移除自定义API: ' + apiName, 'info');
}

let popStateListenerBound = false;
let searchShortcutListenerBound = false;

function resolveAppPagePath(relPath) {
    if (typeof window !== 'undefined' && typeof window.SourceUtils?.resolveAppPath === 'function') {
        return window.SourceUtils.resolveAppPath(relPath);
    }
    const rel = String(relPath ?? '').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    return rel ? `/${rel}` : '/';
}

function toAppRelativePathname(loc = window.location) {
    const pathname = String(loc?.pathname || '');
    const base = typeof window !== 'undefined' && typeof window.SourceUtils?.getAppBasePath === 'function'
        ? window.SourceUtils.getAppBasePath(loc)
        : '/';
    if (base !== '/' && pathname.startsWith(base)) {
        return `/${pathname.slice(base.length)}`;
    }
    if (base !== '/' && `${pathname}/` === base) {
        return '/';
    }
    return pathname;
}

function isAppAuthBlocked() {
    if (typeof window !== 'undefined' && typeof window.isUiAuthBlocked === 'function') {
        return Boolean(window.isUiAuthBlocked());
    }
    return typeof window !== 'undefined' && typeof window.isAuthReadyForApp === 'function'
        ? !window.isAuthReadyForApp()
        : false;
}

function isEditableShortcutTarget(target) {
    if (!target || typeof target !== 'object') return false;
    if (target.isContentEditable) return true;
    const tag = String(target.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function isAnyModalOpenForShortcut() {
    const checkVisible = typeof window !== 'undefined' && typeof window.SourceUtils?.isElementVisible === 'function'
        ? window.SourceUtils.isElementVisible
        : (typeof window !== 'undefined' && typeof window.isElementVisible === 'function'
            ? window.isElementVisible
            : el => Boolean(el && !el.hidden && el.style?.display !== 'none' && !el.classList?.contains?.('hidden')));
    const modalIds = [
        'modal',
        'passwordModal',
        'disclaimerModal',
        'firstRunGuideModal',
        'showImportBoxModal',
        'importUrlModal',
        'tagManageModal',
        'messageBoxModal'
    ];
    for (const id of modalIds) {
        const el = document.getElementById(id);
        if (el && checkVisible(el)) return true;
    }
    for (const id of ['settingsPanel', 'historyPanel']) {
        const el = document.getElementById(id);
        if (el && !el.hidden && el.style?.display !== 'none' && el.classList?.contains?.('show')) {
            return true;
        }
    }
    const dialogs = document.querySelectorAll?.('[role="dialog"], [aria-modal="true"], .first-run-guide') || [];
    for (const el of dialogs) {
        if (checkVisible(el)) return true;
    }
    return false;
}

function handleSearchFocusShortcut(e) {
    if (!e || e.defaultPrevented || e.isComposing || e.altKey) return;
    const key = String(e.key || '');
    const isSlash = key === '/' && !e.metaKey && !e.ctrlKey;
    const isModK = (key === 'k' || key === 'K') && Boolean(e.metaKey || e.ctrlKey) && !e.shiftKey;
    if (!isSlash && !isModK) return;
    if (isEditableShortcutTarget(e.target)) return;
    if (isAppAuthBlocked()) return;
    if (isAnyModalOpenForShortcut()) return;
    const input = document.getElementById('searchInput');
    if (!input || typeof input.focus !== 'function') return;
    e.preventDefault?.();
    input.focus();
    input.select?.();
}

function getSearchQueryFromLocation(loc = window.location, state = window.history?.state) {
    const pathname = toAppRelativePathname(loc);
    if (pathname.startsWith('/s=')) {
        try {
            return decodeURIComponent(pathname.slice(3)).trim();
        } catch {
            return '';
        }
    }
    try {
        const params = new URLSearchParams(String(loc?.search || ''));
        const paramQuery = String(params.get('s') || '').trim();
        if (paramQuery) return paramQuery;
    } catch {
        // 忽略无效查询串
    }
    if (pathname && pathname !== '/' && pathname !== '/index.html' && state && typeof state.search === 'string') {
        return state.search.trim();
    }
    return '';
}

function handlePopState(event) {
    const keyword = getSearchQueryFromLocation(window.location, event?.state);
    if (!keyword) {
        resetSearchArea({ pushHistory: false });
        return;
    }
    const input = document.getElementById('searchInput');
    if (input) input.value = keyword;
    if (typeof toggleClearButton === 'function') toggleClearButton();
    void search({ skipHistory: true });
}

// 设置事件监听器
function setupEventListeners() {
    // 回车搜索（忽略输入法组合态）
    document.getElementById('searchInput').addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.isComposing) {
            search();
        }
    });

    // 全局搜索聚焦快捷键：/ 或 Cmd/Ctrl+K
    if (!searchShortcutListenerBound && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        searchShortcutListenerBound = true;
        document.addEventListener('keydown', handleSearchFocusShortcut);
    }

    // 浏览器前进/后退时同步首页或对应搜索结果（不再重复 pushState）
    if (!popStateListenerBound && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        popStateListenerBound = true;
        window.addEventListener('popstate', handlePopState);
    }

    // 点击外部关闭设置面板（历史面板外部点击由 ui.js 统一处理）
    document.addEventListener('click', function (e) {
        const settingsPanel = document.querySelector('#settingsPanel.show');
        if (!settingsPanel) return;
        const settingsButton = document.querySelector('button[onclick="toggleSettings(event)"]');
        const blocked = typeof window.isPanelOutsideClickBlocked === 'function'
            ? window.isPanelOutsideClickBlocked(e, settingsPanel, settingsButton)
            : Boolean(
                settingsPanel.contains?.(e?.target)
                || settingsButton?.contains?.(e?.target)
                || (typeof e?.composedPath === 'function' && (e.composedPath().includes(settingsPanel) || (settingsButton && e.composedPath().includes(settingsButton))))
            );
        if (blocked) return;
        if (typeof window.closeSettingsPanel === 'function') {
            window.closeSettingsPanel();
        } else {
            settingsPanel.classList.remove('show');
            settingsPanel.setAttribute?.('aria-hidden', 'true');
            window.closeSettingsPasswordForm?.();
        }
    });

    // 黄色内容过滤开关事件绑定
    const yellowFilterToggle = document.getElementById('yellowFilterToggle');
    if (yellowFilterToggle) {
        yellowFilterToggle.addEventListener('change', function (e) {
            localStorage.setItem('yellowFilterEnabled', e.target.checked);

            // 控制黄色内容接口的显示状态
            const adultdiv = document.getElementById('adultdiv');
            if (adultdiv) {
                if (e.target.checked === true) {
                    adultdiv.style.display = 'none';
                } else if (e.target.checked === false) {
                    adultdiv.style.display = ''
                }
            } else {
                // 添加成人API列表
                addAdultAPI();
            }

            updateSelectedApiCount();
            checkAdultAPIsSelected();
            if (typeof window.refreshDoubanAdultTagState === 'function') {
                window.refreshDoubanAdultTagState();
            }
            window.SourceAutopilot?.renderNotice?.();
            window.SourceBenchmark?.renderNotice?.(null);

            // 切换黄色过滤开关后立即重新筛选并渲染当前搜索结果
            const sourceResults = rawSearchResults.length ? rawSearchResults : currentSearchResults;
            if (sourceResults.length) {
                currentSearchResults = sortSearchResultsStably(filterYellowContentResults(sourceResults));
                currentSearchGroups = typeof LibreExperience !== 'undefined' && LibreExperience?.groupResults
                    ? LibreExperience.groupResults(currentSearchResults)
                    : currentSearchResults.map(item => [item]);
                renderSearchResults(
                    lastSearchRender.query,
                    currentSearchGroups,
                    lastSearchRender.completed,
                    lastSearchRender.total
                );
            }
        });
    }

    // 广告过滤开关事件绑定
    const adFilterToggle = document.getElementById('adFilterToggle');
    if (adFilterToggle) {
        adFilterToggle.addEventListener('change', function (e) {
            localStorage.setItem(PLAYER_CONFIG.adFilteringStorage, e.target.checked);
        });
    }
}

// 清空内存搜索状态与输入框（登出/未授权清理用，不改动历史栈或豆瓣显示）
function resetSearchState() {
    cancelActiveSearch();
    hasActiveSearchSnapshot = false;
    activeSearchCompletedSources.clear();
    currentSearchResults = [];
    rawSearchResults = [];
    currentSearchGroups = [];
    currentSearchGroupsByKey = new Map();
    lastSearchRender = { query: '', completed: 0, total: 0 };
    searchFilterBarSignature = '';
    const input = document.getElementById('searchInput');
    if (input) {
        input.value = '';
    }
    const clearButton = document.getElementById('clearSearchInput');
    clearButton?.classList?.add('hidden');
}
window.resetSearchState = resetSearchState;

// 重置搜索区域
function resetSearchArea({ pushHistory = true } = {}) {
    resetSearchState();
    // 清理搜索结果
    document.getElementById('results').innerHTML = '';
    const filterBar = document.getElementById('searchFilterBar');
    if (filterBar) {
        filterBar.hidden = true;
        filterBar.innerHTML = '';
    }

    // 恢复搜索区域的样式
    document.getElementById('resultsArea').classList.add('hidden');
    window.renderContinueWatching?.();
    window.renderWatchLater?.();

    // 确保页脚正确显示，移除相对定位
    const footer = document.querySelector('.footer');
    if (footer) {
        footer.style.position = '';
    }

    // 如果有豆瓣功能，检查是否需要显示豆瓣推荐区域
    if (typeof updateDoubanVisibility === 'function') {
        updateDoubanVisibility();
    }

    // 重置URL为主页
    const homeTitle = `LibreTV - 免费在线视频搜索与观看平台`;
    try {
        if (pushHistory) {
            window.history.pushState({}, homeTitle, resolveAppPagePath(''));
        }
        // 更新页面标题
        document.title = homeTitle;
    } catch (e) {
        console.error('更新浏览器历史失败:', e);
    }
}

function requireAppAuth() {
    if (typeof window.requireAuth === 'function') {
        return window.requireAuth();
    }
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
}

// 搜索功能 - 修改为支持多选API和多页结果
async function search(options = {}) {
    const skipHistory = options?.skipHistory === true;
    // 强化的密码保护校验 - 复用 password.js 的 requireAuth
    if (!requireAppAuth()) return;
    const query = document.getElementById('searchInput').value.trim();

    if (!query) {
        showToast('请输入搜索内容', 'info');
        return;
    }

    if (selectedAPIs.length === 0) {
        showToast('请至少选择一个API源', 'warning');
        return;
    }

    const searchableApiIds = getSearchableApiIds(selectedAPIs);
    if (searchableApiIds.length === 0) {
        showToast('黄色内容过滤已开启，当前选中的黄色资源站已被跳过', 'warning');
        return;
    }

    const request = ++activeSearchRequest;
    activeSearchController?.abort();
    if (window.SearchFilter) searchFilter = window.SearchFilter.defaultFilter();
    searchFilterBarSignature = '';
    const controller = new AbortController();
    activeSearchController = controller;
    showLoading();
    saveSearchHistory(query);
    let allResults = [];
    rawSearchResults = [];
    hasActiveSearchSnapshot = true;
    activeSearchPendingSources = new Set(searchableApiIds);
    activeSearchCompletedSources = new Set();
    let completed = 0;
    let loadingVisible = true;
    const resultsArea = document.getElementById('resultsArea');
    resultsArea.classList.remove('hidden');
    document.getElementById('doubanArea')?.classList.add('hidden');
    document.getElementById('continueWatching')?.classList.add('hidden');
    document.getElementById('watchLater')?.classList.add('hidden');
    const releaseLoading = () => { if (loadingVisible) { hideLoading(); loadingVisible = false; } };
    try {
        if (!skipHistory) {
            window.history.pushState({search: query}, `搜索: ${query} - LibreTV`, resolveAppPagePath(`s=${encodeURIComponent(query)}`));
        }
        document.title = `搜索: ${query} - LibreTV`;
    } catch (error) { console.warn('更新浏览器历史失败:', error); }
    let renderRafId = null;
    let pendingRender = false;
    const flushUpdate = () => {
        renderRafId = null;
        pendingRender = false;
        if (request !== activeSearchRequest) return;
        rawSearchResults = [...allResults];
        const visibleResults = sortSearchResultsStably(filterYellowContentResults(allResults));
        currentSearchResults = visibleResults;
        currentSearchGroups = LibreExperience.groupResults(visibleResults);
        renderSearchResults(query, currentSearchGroups, completed, searchableApiIds.length);
        releaseLoading();
    };
    const update = (immediate = false) => {
        if (request !== activeSearchRequest) return;
        if (immediate || typeof requestAnimationFrame !== 'function') {
            if (renderRafId !== null && typeof cancelAnimationFrame === 'function') {
                cancelAnimationFrame(renderRafId);
                renderRafId = null;
            }
            flushUpdate();
            return;
        }
        if (pendingRender) return;
        pendingRender = true;
        renderRafId = requestAnimationFrame(flushUpdate);
    };
    await Promise.all(searchableApiIds.map(async apiId => {
        try {
            await searchByAPIAndKeyWord(apiId, query, batch => {
                if (request !== activeSearchRequest || controller.signal.aborted) return;
                allResults.push(...batch);
                update();
            }, controller.signal);
        } finally {
            if (request !== activeSearchRequest) return;
            activeSearchPendingSources.delete(apiId);
            activeSearchCompletedSources.add(apiId);
            completed++;
            update();
        }
    }));
    if (request === activeSearchRequest) {
        update(true);
        releaseLoading();
    }
}

function cancelActiveSearch() {
    activeSearchRequest++;
    activeSearchController?.abort();
    activeSearchController = null;
    activeSearchPendingSources.clear();
    hideLoading();
}
window.cancelActiveSearch = cancelActiveSearch;

// 搜索结果上方的筛选排序栏：选项结构不变时原地更新计数，避免流式到达时重建 DOM 打断下拉框
function updateSearchFilterBarCounts(bar, groups, options) {
    const kindCounts = new Map([['', groups.length], ...options.kinds.map(item => [item.value, item.count])]);
    for (const chip of bar.querySelectorAll?.('[data-filter-kind]') || []) {
        const value = chip.dataset?.filterKind ?? chip.getAttribute?.('data-filter-kind') ?? '';
        const count = kindCounts.get(value) || 0;
        let small = chip.querySelector?.('small');
        if (count > 0) {
            if (!small && typeof document.createElement === 'function') {
                small = document.createElement('small');
                chip.appendChild?.(small);
            }
            if (small && small.textContent !== String(count)) small.textContent = String(count);
        } else if (small) {
            small.remove?.();
        }
    }
    const selectLists = { year: options.years, region: options.regions };
    for (const [key, list] of Object.entries(selectLists)) {
        const selectEl = bar.querySelector?.(`select[data-filter-key="${key}"]`);
        if (!selectEl) continue;
        const countMap = new Map(list.map(item => [item.value, item.count]));
        for (const optionEl of selectEl.options || selectEl.children || []) {
            if (!optionEl.value) continue;
            const count = countMap.get(optionEl.value) || 0;
            const label = `${optionEl.value}${count ? `（${count}）` : ''}`;
            if (optionEl.textContent !== label) optionEl.textContent = label;
        }
    }
}

function renderSearchFilterBar(groups) {
    const bar = document.getElementById('searchFilterBar');
    if (!bar || !window.SearchFilter || !searchFilter) return;
    if (!groups.length) {
        bar.hidden = true;
        bar.innerHTML = '';
        searchFilterBarSignature = '';
        return;
    }
    const options = window.SearchFilter.options(groups);
    const signature = JSON.stringify([
        options.kinds.map(option => option.value),
        options.years.map(option => option.value),
        options.regions.map(option => option.value),
        Boolean(options.hasRatings),
        Boolean(options.hasUpdates),
        searchFilter
    ]);
    bar.hidden = false;
    if (signature === searchFilterBarSignature) {
        updateSearchFilterBarCounts(bar, groups, options);
        return;
    }
    searchFilterBarSignature = signature;

    const chip = (value, label, count) => `<button type="button" class="search-filter-chip ${searchFilter.kind === value ? 'is-active' : ''}"
            data-filter-kind="${escapeHtmlAttr(value)}" aria-pressed="${searchFilter.kind === value}">${escapeHtmlAttr(label)}${count ? `<small>${count}</small>` : ''}</button>`;
    const select = (key, label, allLabel, list) => {
        const values = list.map(option => option.value);
        // 已选值暂时不在结果里时仍保留在下拉框中
        if (searchFilter[key] && !values.includes(searchFilter[key])) list = [{ value: searchFilter[key], count: 0 }, ...list];
        return `<label class="search-filter-select"><span class="sr-only">${label}</span>
            <select data-filter-key="${key}" aria-label="${label}">
                <option value="">${allLabel}</option>
                ${list.map(option => `<option value="${escapeHtmlAttr(option.value)}" ${searchFilter[key] === option.value ? 'selected' : ''}>${escapeHtmlAttr(option.value)}${option.count ? `（${option.count}）` : ''}</option>`).join('')}
            </select></label>`;
    };
    const sorts = window.SearchFilter.SORTS.filter(sort =>
        (sort.value !== 'rating' || options.hasRatings || searchFilter.sort === 'rating') &&
        (sort.value !== 'updated' || options.hasUpdates || searchFilter.sort === 'updated'));

    bar.innerHTML = `
        <div class="search-filter-kinds" role="group" aria-label="类型">
            ${chip('', '全部', groups.length)}
            ${options.kinds.map(kind => chip(kind.value, kind.value, kind.count)).join('')}
        </div>
        <div class="search-filter-selects">
            ${select('year', '年份', '全部年份', options.years)}
            ${select('region', '地区', '全部地区', options.regions)}
            <label class="search-filter-select"><span class="sr-only">排序</span>
                <select data-filter-key="sort" aria-label="排序">
                    ${sorts.map(sort => `<option value="${sort.value}" ${searchFilter.sort === sort.value ? 'selected' : ''}>${sort.label}</option>`).join('')}
                </select></label>
            ${window.SearchFilter.isFiltered(searchFilter) ? '<button type="button" class="search-filter-clear" data-filter-clear>清除筛选</button>' : ''}
        </div>`;
}

function updateSearchFilter(changes) {
    if (!searchFilter) return;
    searchFilter = { ...searchFilter, ...changes };
    renderSearchResults(lastSearchRender.query, currentSearchGroups, lastSearchRender.completed, lastSearchRender.total);
}

function setupSearchFilterBar() {
    const bar = document.getElementById('searchFilterBar');
    if (!bar || bar.dataset.ready) return;
    bar.dataset.ready = 'true';
    bar.addEventListener('click', event => {
        const kindButton = event.target.closest('[data-filter-kind]');
        if (kindButton) return updateSearchFilter({ kind: kindButton.dataset.filterKind });
        if (event.target.closest('[data-filter-clear]')) updateSearchFilter({ kind: '', year: '', region: '' });
    });
    bar.addEventListener('change', event => {
        const key = event.target.dataset?.filterKey;
        if (key) updateSearchFilter({ [key]: event.target.value });
    });
}
document.addEventListener('DOMContentLoaded', setupSearchFilterBar);

function getSearchGroupKey(group) {
    const item = Array.isArray(group) ? group[0] : null;
    if (!item) return '';
    const info = window.QuickPlay?.logic?.identity
        ? window.QuickPlay.logic.identity(item)
        : {
            title: item.vod_name || item.title || '',
            year: String(item.vod_year || '').match(/(?:19|20)\d{2}/)?.[0] || '',
            kind: normalizeVideoMeta('', item.type_name || '').kind
        };
    const normTitle = String(info.title || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
    if (normTitle && info.year && info.kind) {
        return `${normTitle}|${info.year}|${info.kind}`;
    }
    return `${item.source_code || ''}:${item.vod_id || ''}`;
}

function rebuildSearchGroupsMap(groups) {
    const nextMap = new Map();
    for (let i = 0; i < groups.length; i++) {
        const group = groups[i];
        const baseKey = getSearchGroupKey(group) || `group:${i}`;
        let key = baseKey;
        let suffix = 1;
        while (nextMap.has(key)) {
            key = `${baseKey}#${suffix++}`;
        }
        nextMap.set(key, group);
    }
    currentSearchGroupsByKey = nextMap;
    return nextMap;
}

function resolveSearchGroup(keyOrIndex) {
    if (typeof keyOrIndex === 'string' && currentSearchGroupsByKey.has(keyOrIndex)) {
        return currentSearchGroupsByKey.get(keyOrIndex);
    }
    if (typeof keyOrIndex === 'number' && currentSearchGroups[keyOrIndex]) {
        return currentSearchGroups[keyOrIndex];
    }
    if (typeof keyOrIndex === 'string' && /^\d+$/.test(keyOrIndex)) {
        return currentSearchGroups[Number(keyOrIndex)] || null;
    }
    return null;
}

function setCardBadge(badgesWrap, name, text, className) {
    let badge = badgesWrap.querySelector?.(`[data-search-badge="${name}"]`);
    if (!text) {
        badge?.remove?.();
        return;
    }
    if (!badge) {
        badge = document.createElement('span');
        badge.setAttribute('data-search-badge', name);
        badgesWrap.appendChild(badge);
    }
    if (badge.className !== className) badge.className = className;
    if (badge.textContent !== text) badge.textContent = text;
}

const failedSearchCoverUrls = new WeakMap();
const SEARCH_CARD_COVER_HTML = '<img data-search-img="true" class="h-full w-full object-cover transition-transform hover:scale-110" loading="lazy" referrerpolicy="no-referrer"><div class="absolute inset-0 bg-gradient-to-r from-black/30 to-transparent"></div>';

function createSearchCoverContainer(coverUrl, name) {
    const coverWrap = document.createElement('div');
    coverWrap.className = 'relative flex-shrink-0 search-card-img-container';
    coverWrap.setAttribute('data-search-cover', 'true');
    coverWrap.innerHTML = SEARCH_CARD_COVER_HTML;
    const img = coverWrap.querySelector('img');
    img.src = coverUrl;
    img.dataset.originalSrc = coverUrl;
    img.setAttribute('data-original-src', coverUrl);
    img.alt = name;
    img.addEventListener?.('error', () => {
        window.setImageProxyFallback?.(img, img.dataset?.originalSrc || img.getAttribute?.('data-original-src'), '无封面');
    });
    return coverWrap;
}

function createSearchResultCard(groupKey) {
    const card = document.createElement('div');
    card.className = 'card-hover bg-[#111] rounded-lg overflow-hidden cursor-pointer transition-all hover:scale-[1.02] h-full shadow-sm hover:shadow-md';
    card.dataset.groupKey = groupKey;
    card.setAttribute('data-group-key', groupKey);
    card.setAttribute('role', 'article');

    const layout = document.createElement('div');
    layout.className = 'flex h-full';
    layout.setAttribute('data-search-layout', 'true');

    const body = document.createElement('div');
    body.className = 'p-2 flex flex-col flex-grow';

    const top = document.createElement('div');
    top.className = 'flex-grow';

    const title = document.createElement('h3');
    title.className = 'font-semibold mb-2 break-words line-clamp-2';

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'search-card-primary';
    playBtn.setAttribute('data-search-action', 'play');
    playBtn.addEventListener?.('click', event => {
        event.stopPropagation?.();
        quickPlaySearchResult(card.dataset?.groupKey || card.getAttribute?.('data-group-key'));
    });
    title.appendChild(playBtn);

    const badges = document.createElement('div');
    badges.className = 'flex flex-wrap gap-1 mb-2';
    badges.setAttribute('data-search-badges', 'true');

    const version = document.createElement('p');
    version.className = 'text-gray-400 line-clamp-2 overflow-hidden mb-2';
    version.setAttribute('data-search-version', 'true');

    top.appendChild(title);
    top.appendChild(badges);
    top.appendChild(version);

    const footer = document.createElement('div');
    footer.className = 'flex justify-between items-center mt-1 pt-1 border-t border-gray-800';

    const sourceSlot = document.createElement('div');
    sourceSlot.setAttribute('data-search-source-slot', 'true');

    const detailsBtn = document.createElement('button');
    detailsBtn.type = 'button';
    detailsBtn.className = 'quick-card-details';
    detailsBtn.setAttribute('data-search-action', 'details');
    detailsBtn.addEventListener?.('click', event => {
        event.stopPropagation?.();
        quickPlaySearchResult(card.dataset?.groupKey || card.getAttribute?.('data-group-key'), true);
    });

    const watchLaterBtn = document.createElement('button');
    watchLaterBtn.type = 'button';
    watchLaterBtn.className = 'quick-card-details';
    watchLaterBtn.setAttribute('data-search-action', 'watch-later');
    watchLaterBtn.textContent = '稍后看';
    watchLaterBtn.addEventListener?.('click', event => {
        event.stopPropagation?.();
        saveSearchResultForLater(card.dataset?.groupKey || card.getAttribute?.('data-group-key'));
    });

    footer.appendChild(sourceSlot);
    footer.appendChild(detailsBtn);
    footer.appendChild(watchLaterBtn);

    body.appendChild(top);
    body.appendChild(footer);
    layout.appendChild(body);
    card.appendChild(layout);

    card.addEventListener?.('click', () => {
        quickPlaySearchResult(card.dataset?.groupKey || card.getAttribute?.('data-group-key'));
    });

    return card;
}

function updateSearchResultCard(card, group, rating, groupKey) {
    const item = group[0];
    const name = String(item.vod_name || '');
    const resultTypeLabel = getResultTypeLabel(item);
    const resultTypeClass = getResultTypeLabelClass(item);
    const sourceText = group.length > 1 ? `${group.length} 个来源` : (item.source_name ? String(item.source_name) : '');
    const coverCandidates = [];
    for (const candidate of group) {
        const candidateCode = candidate.source_code || '';
        const candidateBase = candidate.api_url || (candidateCode && API_SITES[candidateCode]?.api) || '';
        const normalized = normalizeImageUrl(candidate.vod_pic, candidateBase);
        if (normalized && !coverCandidates.includes(normalized)) coverCandidates.push(normalized);
    }
    const coverUrl = coverCandidates[0] || '';
    const hasCover = Boolean(coverUrl);

    if (card.dataset) card.dataset.groupKey = groupKey;
    if (card.getAttribute?.('data-group-key') !== groupKey) {
        card.setAttribute?.('data-group-key', groupKey);
    }
    if (item.api_url) {
        if (card.getAttribute?.('data-api-url') !== item.api_url) {
            card.setAttribute?.('data-api-url', item.api_url);
        }
    } else if (card.getAttribute?.('data-api-url')) {
        card.removeAttribute?.('data-api-url');
    }

    const layout = card.querySelector?.('[data-search-layout]');
    const existingCover = layout?.querySelector?.('[data-search-cover]');
    if (hasCover) {
        if (!existingCover) {
            const coverWrap = createSearchCoverContainer(coverUrl, name);
            if (typeof layout?.insertBefore === 'function') {
                layout.insertBefore(coverWrap, layout.firstChild || null);
            } else {
                layout?.appendChild?.(coverWrap);
            }
        } else {
            const img = existingCover.querySelector?.('[data-search-img]') || existingCover.querySelector?.('img');
            if (img) {
                const currentOrig = img.dataset?.originalSrc || img.getAttribute?.('data-original-src') || '';
                const isPlaceholder = img.dataset?.isPlaceholder === 'true'
                    || img.getAttribute?.('data-is-placeholder') === 'true'
                    || /^data:image\/svg\+xml/i.test(String(img.src || ''));
                let failedSet = failedSearchCoverUrls.get(img);
                if (isPlaceholder && currentOrig) {
                    if (!failedSet) {
                        failedSet = new Set();
                        failedSearchCoverUrls.set(img, failedSet);
                    }
                    failedSet.add(currentOrig);
                }
                const replacementUrl = !currentOrig
                    ? (coverCandidates.find(url => !failedSet?.has(url)) || '')
                    : (isPlaceholder ? (coverCandidates.find(url => url !== currentOrig && !failedSet?.has(url)) || '') : '');
                if (replacementUrl) {
                    img.src = replacementUrl;
                    if (img.dataset) {
                        img.dataset.originalSrc = replacementUrl;
                        delete img.dataset.proxyFallbackTried;
                        delete img.dataset.isPlaceholder;
                    }
                    img.setAttribute?.('data-original-src', replacementUrl);
                    img.removeAttribute?.('data-is-placeholder');
                    img.classList?.remove?.('object-contain');
                }
                if (img.alt !== name) img.alt = name;
            }
        }
    } else if (existingCover) {
        existingCover.remove?.();
    }

    const title = card.querySelector?.('h3');
    if (title) {
        const playBtn = title.querySelector?.('[data-search-action="play"]') || title;
        if (playBtn.textContent !== name) playBtn.textContent = name;
        if (playBtn !== title) playBtn.setAttribute?.('aria-label', `播放 ${name}`);
        if (title.getAttribute?.('title') !== name) title.setAttribute?.('title', name);
        title.classList?.toggle?.('text-center', !hasCover);
    }

    const badges = card.querySelector?.('[data-search-badges]');
    if (badges) {
        badges.classList?.toggle?.('justify-center', !hasCover);
        setCardBadge(badges, 'type', resultTypeLabel, `text-xs py-0.5 px-1.5 rounded ${resultTypeClass}`);
        setCardBadge(badges, 'year', item.vod_year ? String(item.vod_year) : '', 'text-xs py-0.5 px-1.5 rounded bg-opacity-20 bg-purple-500 text-purple-300');
        setCardBadge(badges, 'rating', rating > 0 ? `★ ${rating.toFixed(1)}` : '', 'search-card-rating text-xs py-0.5 px-1.5 rounded');
    }

    const version = card.querySelector?.('[data-search-version]');
    if (version) {
        const versionText = searchCardVersionText(group) || '暂无介绍';
        if (version.textContent !== versionText) version.textContent = versionText;
        version.classList?.toggle?.('text-center', !hasCover);
    }

    const sourceSlot = card.querySelector?.('[data-search-source-slot]');
    if (sourceSlot) {
        let pill = sourceSlot.querySelector?.('span');
        if (!sourceText) {
            pill?.remove?.();
        } else {
            if (!pill) {
                pill = document.createElement('span');
                pill.className = 'bg-[#222] text-xs px-1.5 py-0.5 rounded-full';
                sourceSlot.appendChild(pill);
            }
            if (pill.textContent !== sourceText) pill.textContent = sourceText;
        }
    }

    const detailsBtn = card.querySelector?.('[data-search-action="details"]');
    if (detailsBtn) {
        const detailsLabel = group.length > 1 ? '来源' : '详情';
        if (detailsBtn.textContent !== detailsLabel) detailsBtn.textContent = detailsLabel;
        detailsBtn.setAttribute?.('aria-label', `查看 ${name} ${detailsLabel}`);
    }
    const watchLaterBtn = card.querySelector?.('[data-search-action="watch-later"]');
    if (watchLaterBtn) {
        watchLaterBtn.setAttribute?.('aria-label', `将 ${name} 加入稍后看`);
    }
}

function renderSearchResults(query, groups, completed, total) {
    lastSearchRender = { query, completed, total };
    const resultsDiv = document.getElementById('results');
    const keyByGroup = new Map();
    const groupsMap = rebuildSearchGroupsMap(groups);
    for (const [key, group] of groupsMap.entries()) {
        keyByGroup.set(group, key);
    }

    renderSearchFilterBar(groups);
    const entries = window.SearchFilter && searchFilter
        ? window.SearchFilter.apply(groups, query, searchFilter)
        : groups.map((group, index) => ({ group, index, rating: 0 }));
    const filtered = Boolean(window.SearchFilter?.isFiltered(searchFilter || {}));
    const count = document.getElementById('searchResultsCount');
    if (count) count.textContent = filtered ? `${entries.length} / ${groups.length}` : String(groups.length);
    const status = document.getElementById('searchProgress');
    if (status) status.textContent = completed < total ? `已搜索 ${completed}/${total} 个来源，结果持续更新` : `已完成 ${total} 个来源`;
    if (!groups.length) {
        resultsDiv.innerHTML = `<div class="col-span-full text-center py-16 text-gray-400">${completed < total ? '正在查找影片…' : '没有找到匹配的结果，请尝试其他关键词或数据源'}</div>`;
        return;
    }
    if (!entries.length) {
        resultsDiv.innerHTML = `<div class="col-span-full text-center py-16 text-gray-400">没有符合筛选条件的结果
            <button type="button" class="search-filter-clear ml-2" onclick="updateSearchFilter({ kind: '', year: '', region: '' })">清除筛选</button></div>`;
        return;
    }
    try {
        const existingByKey = new Map();
        const staleNonCards = [];
        for (const child of Array.from(resultsDiv.children || [])) {
            const key = child.dataset?.groupKey ?? child.getAttribute?.('data-group-key');
            if (key) {
                if (existingByKey.has(key)) {
                    child.remove?.();
                } else {
                    existingByKey.set(key, child);
                }
            } else {
                staleNonCards.push(child);
            }
        }
        staleNonCards.forEach(node => node.remove?.());

        entries.forEach(({ group, rating }, slotIndex) => {
            const groupKey = keyByGroup.get(group) || getSearchGroupKey(group);
            if (!groupsMap.has(groupKey)) groupsMap.set(groupKey, group);
            let card = existingByKey.get(groupKey);
            if (card) {
                existingByKey.delete(groupKey);
            } else {
                card = createSearchResultCard(groupKey);
            }
            updateSearchResultCard(card, group, rating, groupKey);

            const currentAtSlot = resultsDiv.children?.[slotIndex] || null;
            if (currentAtSlot !== card) {
                const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
                const preserveFocus = activeEl && card.contains?.(activeEl) ? activeEl : null;
                if (typeof resultsDiv.insertBefore === 'function') {
                    resultsDiv.insertBefore(card, currentAtSlot);
                } else {
                    resultsDiv.appendChild?.(card);
                }
                if (preserveFocus && typeof document !== 'undefined' && document.activeElement !== preserveFocus) {
                    preserveFocus.focus?.({ preventScroll: true });
                }
            }
        });

        for (const staleCard of existingByKey.values()) {
            staleCard.remove?.();
        }
    } catch (error) {
        console.error('搜索结果渲染失败:', error);
    }
}

// 切换清空按钮的显示状态
function toggleClearButton() {
    const searchInput = document.getElementById('searchInput');
    const clearButton = document.getElementById('clearSearchInput');
    if (searchInput.value !== '') {
        clearButton.classList.remove('hidden');
    } else {
        clearButton.classList.add('hidden');
    }
}

// 清空搜索框内容
function clearSearchInput() {
    const searchInput = document.getElementById('searchInput');
    if (searchInput) searchInput.value = '';
    const clearButton = document.getElementById('clearSearchInput');
    clearButton?.classList?.add('hidden');
    searchInput?.focus?.();
}

// 劫持搜索框的value属性以检测外部修改
function hookInput() {
    const input = document.getElementById('searchInput');
    if (!input) return;
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    const initial = descriptor.get.call(input);

    // 重写 value 属性的 getter 和 setter
    Object.defineProperty(input, 'value', {
        get: function () {
            // 确保读取时返回字符串（即使原始值为 undefined/null）
            const originalValue = descriptor.get.call(this);
            return originalValue != null ? String(originalValue) : '';
        },
        set: function (value) {
            // 显式将值转换为字符串后写入
            const strValue = String(value);
            descriptor.set.call(this, strValue);
            this.dispatchEvent(new Event('input', { bubbles: true }));
        }
    });

    // 保留 DOMContentLoaded 前/bfcache 已有输入值，且不派发合成 input 事件
    descriptor.set.call(input, initial != null ? String(initial) : '');
}
document.addEventListener('DOMContentLoaded', hookInput);

function normalizeMovieSourceTitle(title) {
    return String(title || '').toLowerCase().replace(/\s+/g, '');
}

function movieSourceName(sourceCode) {
    if (typeof window !== 'undefined' && typeof window.SourceUtils?.getSourceName === 'function') {
        return window.SourceUtils.getSourceName(sourceCode, String(sourceCode || '').startsWith('custom_') ? '自定义资源' : '');
    }
    if (API_SITES[sourceCode]) return API_SITES[sourceCode].name;
    if (sourceCode.startsWith('custom_')) {
        return getCustomApiInfo(sourceCode.slice(7))?.name || '自定义资源';
    }
    return sourceCode;
}

function normalizeVideoMeta(yearValue = '', typeValue = '') {
    const rawYear = String(yearValue || '').match(/(?:19|20)\d{2}/)?.[0] || '';
    const typeText = String(typeValue || '');
    const rawKind = /纪录|记录|动画|动漫|综艺|晚会|真人秀|番剧/.test(typeText)
        ? ''
        : /片|电影|movie/i.test(typeText)
            ? 'movie'
            : /剧(?!情)|tv|series/i.test(typeText)
                ? 'tv'
                : '';
    if (window.QuickPlay?.logic?.identity) {
        const info = window.QuickPlay.logic.identity({ vod_year: yearValue, type_name: typeValue });
        return { year: info.year || rawYear, kind: info.kind };
    }
    return { year: rawYear, kind: rawKind };
}

function getBestMovieSourceIndex(session) {
    let bestIndex = -1;
    let bestScore = 0;
    session.entries.forEach((entry, index) => {
        const score = entry.status === 'ok' ? window.SourceSpeed.scoreResult(entry.speed) : -1;
        if (score > bestScore) {
            bestScore = score;
            bestIndex = index;
        }
    });
    return bestIndex;
}

function describeMovieSourceEntry(entry) {
    let status = '测速中…';
    let statusClass = 'pending';
    let title = '';
    if (entry.status === 'ok') {
        const described = window.SourceSpeed.describeResult(entry.speed);
        status = described.label;
        title = described.title;
        statusClass = { smooth: 'good', ok: 'medium', slow: 'poor' }[entry.speed.verdict] || 'good';
    } else if (entry.status === 'missing') {
        status = '无同名影片';
        statusClass = 'unavailable';
    } else if (entry.status === 'error') {
        status = entry.error || '测速失败';
        statusClass = 'unmeasured';
    }
    return { status, statusClass, title };
}

function renderMovieSourcePanel(session) {
    const bestIndex = getBestMovieSourceIndex(session);
    const options = session.entries.map((entry, index) => {
        const { status, statusClass, title } = describeMovieSourceEntry(entry);
        const isBest = index === bestIndex;
        return `<button type="button" data-source-code="${escapeHtmlAttr(entry.sourceCode)}" class="source-probe-option ${index === session.selectedIndex ? 'is-active' : ''} ${isBest ? 'is-best' : ''}"
                    onclick="selectMovieSource(${index})" ${entry.vodId ? '' : 'disabled'} ${title ? `title="${escapeHtmlAttr(title)}"` : ''}>
                    <span class="source-probe-name">${escapeHtmlAttr(entry.name)}${isBest ? '<span class="source-probe-best">推荐</span>' : ''}</span>
                    <span class="source-probe-status ${statusClass}">${escapeHtmlAttr(status)}</span>
                </button>`;
    }).join('');
    return `<section id="movieSourcePanel" class="source-probe-panel" aria-label="可选资源测速">
                <div class="source-probe-heading">
                    <strong>选择资源</strong><span>逐个下载真实视频分片，按下载带宽与视频码率评估流畅度；悬停查看延迟与码率</span>
                </div>
                <div class="source-probe-options">${options}</div>
            </section>`;
}

function applyMovieSourceButtonState(btn, entry, index, isActive, isBest) {
    const { status, statusClass, title } = describeMovieSourceEntry(entry);
    btn.disabled = !entry.vodId;
    btn.classList?.add?.('source-probe-option');
    btn.classList?.toggle?.('is-active', isActive);
    btn.classList?.toggle?.('is-best', isBest);
    const nextOnclick = `selectMovieSource(${index})`;
    if (btn.getAttribute?.('onclick') !== nextOnclick) {
        btn.setAttribute?.('onclick', nextOnclick);
    }
    if (title) {
        if (btn.getAttribute?.('title') !== title) btn.setAttribute?.('title', title);
    } else if (btn.getAttribute?.('title')) {
        btn.removeAttribute?.('title');
    }

    let nameEl = btn.querySelector?.('.source-probe-name');
    if (!nameEl) {
        nameEl = document.createElement('span');
        nameEl.className = 'source-probe-name';
        btn.appendChild(nameEl);
    }
    const existingBadge = nameEl.querySelector?.('.source-probe-best');
    const firstNode = nameEl.firstChild;
    if (firstNode && firstNode.nodeType === 3) {
        if (firstNode.nodeValue !== entry.name) firstNode.nodeValue = entry.name;
    } else if (typeof document.createTextNode === 'function') {
        const labelNode = document.createTextNode(entry.name);
        if (existingBadge) nameEl.insertBefore(labelNode, existingBadge);
        else nameEl.appendChild(labelNode);
    } else if (!existingBadge) {
        nameEl.textContent = entry.name;
    }
    if (isBest && !existingBadge) {
        const badge = document.createElement('span');
        badge.className = 'source-probe-best';
        badge.textContent = '推荐';
        nameEl.appendChild(badge);
    } else if (!isBest && existingBadge) {
        existingBadge.remove();
    }

    let statusEl = btn.querySelector?.('.source-probe-status');
    if (!statusEl) {
        statusEl = document.createElement('span');
        btn.appendChild(statusEl);
    }
    const nextStatusClass = `source-probe-status ${statusClass}`;
    if (statusEl.className !== nextStatusClass) statusEl.className = nextStatusClass;
    if (statusEl.textContent !== status) statusEl.textContent = status;
}

function refreshMovieSourcePanel(session) {
    if (activeMovieSourceSession !== session) return;
    const panel = document.getElementById('movieSourcePanel');
    if (!panel) {
        const modalContent = document.getElementById('modalContent');
        if (modalContent?.insertAdjacentHTML) {
            modalContent.insertAdjacentHTML('afterbegin', renderMovieSourcePanel(session));
        }
        return;
    }
    const optionsWrap = panel.querySelector?.('.source-probe-options');
    if (!optionsWrap) return;

    const bestIndex = getBestMovieSourceIndex(session);
    const existingByCode = new Map();
    for (const btn of optionsWrap.querySelectorAll?.('button[data-source-code]') || []) {
        const code = btn.dataset?.sourceCode ?? btn.getAttribute?.('data-source-code');
        if (code !== null && code !== undefined && code !== '') {
            existingByCode.set(code, btn);
        }
    }

    session.entries.forEach((entry, index) => {
        let btn = existingByCode.get(entry.sourceCode);
        if (btn) {
            existingByCode.delete(entry.sourceCode);
        } else {
            btn = document.createElement('button');
            btn.type = 'button';
            btn.dataset.sourceCode = entry.sourceCode;
            btn.setAttribute?.('data-source-code', entry.sourceCode);
        }
        applyMovieSourceButtonState(btn, entry, index, index === session.selectedIndex, index === bestIndex);
        const currentAtSlot = optionsWrap.children?.[index] || null;
        if (currentAtSlot !== btn) {
            if (typeof optionsWrap.insertBefore === 'function') {
                optionsWrap.insertBefore(btn, currentAtSlot);
            } else {
                optionsWrap.appendChild?.(btn);
            }
        }
    });

    for (const staleBtn of existingByCode.values()) {
        staleBtn.remove?.();
    }
}

function movieDetailParams(sourceCode) {
    if (typeof window !== 'undefined' && typeof window.getDetailApiParamsForSource === 'function') {
        const params = window.getDetailApiParamsForSource(sourceCode);
        if (!params) throw new Error('自定义API配置无效');
        return params;
    }
    if (!sourceCode.startsWith('custom_')) return `&source=${encodeURIComponent(sourceCode)}`;
    const customApi = getCustomApiInfo(sourceCode.slice(7));
    if (!customApi) throw new Error('自定义API配置无效');
    let params = `&customApi=${encodeURIComponent(customApi.url)}&source=custom`;
    if (customApi.detail) params += `&customDetail=${encodeURIComponent(customApi.detail)}`;
    return params;
}

function loadMovieSourceDetail(session, entry) {
    if (!entry.detailPromise) {
        let promise;
        if (typeof window !== 'undefined' && typeof window.fetchVodDetail === 'function') {
            promise = window.fetchVodDetail(entry.sourceCode, entry.vodId, {
                signal: session.controller.signal,
                cacheBust: true
            });
        } else {
            let params;
            try {
                params = movieDetailParams(entry.sourceCode);
            } catch (error) {
                return Promise.reject(error);
            }
            promise = fetch(`${resolveAppPagePath('api/detail')}?id=${encodeURIComponent(entry.vodId)}${params}&_t=${Date.now()}`, {
                signal: session.controller.signal
            }).then(async response => {
                if (response.status === 401) window.handleAuthExpired?.();
                if (!response.ok) throw new Error(`详情请求失败 (${response.status})`);
                return response.json();
            });
        }
        const tracked = promise.catch(error => {
            if (entry.detailPromise === tracked) {
                entry.detailPromise = null;
            }
            throw error;
        });
        entry.detailPromise = tracked;
    }
    return entry.detailPromise;
}

// 同名不同年份的作品（如 1987 版与 2010 版《红楼梦》）不是同一部：两边都有年份时，相差超过一年就不算。
function movieSourceYear(item) {
    return Number(String(item?.vod_year || '').match(/(?:19|20)\d{2}/)?.[0] || 0);
}

function isSameMovieSource(item, titleKey, year) {
    if (normalizeMovieSourceTitle(item?.vod_name) !== titleKey) return false;
    const itemYear = movieSourceYear(item);
    return !year || !itemYear || Math.abs(itemYear - year) <= 1;
}

function createMovieSourceSession(id, title, sourceCode) {
    const normalizedTitle = normalizeMovieSourceTitle(title);
    const existing = activeMovieSourceSession;
    if (existing?.titleKey === normalizedTitle &&
        existing.entries.some(entry => entry.sourceCode === sourceCode && String(entry.vodId) === String(id))) {
        return { session: existing, isNew: false };
    }
    existing?.controller.abort();

    const original = currentSearchResults.find(item =>
        item.source_code === sourceCode && String(item.vod_id) === String(id));
    const fromSearchResults = Boolean(original);
    const year = movieSourceYear(original);
    const entryIsAdult = isAdultSourceId(sourceCode);
    const sourceIds = [...new Set([
        sourceCode,
        ...getSearchableApiIds(selectedAPIs).filter(key => isAdultSourceId(key) === entryIsAdult)
    ])];
    const entries = sourceIds.map(key => {
        const match = fromSearchResults && currentSearchResults.find(item =>
            item.source_code === key && isSameMovieSource(item, normalizedTitle, year));
        const vodId = key === sourceCode ? id : (match?.vod_id || '');
        const isStillSearching = activeSearchPendingSources.has(key);
        const isCompletedMissing = fromSearchResults && (hasActiveSearchSnapshot
            ? (activeSearchCompletedSources.has(key) && !isStillSearching)
            : true);
        return {
            sourceCode: key,
            name: movieSourceName(key),
            vodId,
            vodName: key === sourceCode ? title : (match?.vod_name || title),
            status: vodId ? 'pending' : (isCompletedMissing ? 'missing' : 'searching'),
            detailPromise: null,
            speed: null,
            error: ''
        };
    });
    const session = {
        title,
        titleKey: normalizedTitle,
        year,
        entries,
        selectedIndex: entries.findIndex(entry => entry.sourceCode === sourceCode),
        controller: new AbortController()
    };
    activeMovieSourceSession = session;
    return { session, isNew: true };
}

async function checkMovieSource(session, entry) {
    try {
        if (!entry.vodId) {
            const results = await searchByAPIAndKeyWord(entry.sourceCode, session.title, {
                maxPages: 1,
                signal: session.controller.signal
            });
            const match = results.find(item => isSameMovieSource(item, session.titleKey, session.year));
            if (session.controller.signal.aborted) return;
            if (!match) {
                entry.status = 'missing';
                return;
            }
            entry.vodId = match.vod_id;
            entry.vodName = match.vod_name;
        }
        entry.status = 'testing';
        refreshMovieSourcePanel(session);
        const detail = await loadMovieSourceDetail(session, entry);
        const episodes = Array.isArray(detail.episodes) ? detail.episodes : [];
        const isPlayable = typeof window !== 'undefined' && typeof window.SourceUtils?.isPlayableMediaUrl === 'function'
            ? url => window.SourceUtils.isPlayableMediaUrl(url)
            : url => /^https?:\/\/.+\.(m3u8|mp4|webm|mov|m4v|ts)(\?.*)?$/i.test(url);
        const playableUrl = episodes.find(isPlayable);
        if (!playableUrl) throw new Error('无可播放地址');
        const result = await window.SourceSpeed.probeEpisodeUrl(playableUrl, {
            signal: session.controller.signal
        });
        entry.speed = result;
        entry.status = 'ok';
    } catch (error) {
        if (session.controller.signal.aborted) return;
        entry.error = error?.message === '测速超时' ? '测速超时，可试播' : '未能测速，可试播';
        entry.status = 'error';
    } finally {
        refreshMovieSourcePanel(session);
    }
}

function startMovieSourceChecks(session) {
    let nextIndex = 0;
    const worker = async () => {
        while (nextIndex < session.entries.length && !session.controller.signal.aborted) {
            const entry = session.entries[nextIndex++];
            if (entry.status !== 'missing') await checkMovieSource(session, entry);
        }
    };
    void Promise.all(Array.from({ length: Math.min(3, session.entries.length) }, worker));
}

function selectMovieSource(index) {
    const session = activeMovieSourceSession;
    const entry = session?.entries[index];
    if (!entry?.vodId) return;
    session.selectedIndex = index;
    showDetails(entry.vodId, entry.vodName, entry.sourceCode);
}

window.cancelMovieSourceSpeedChecks = () => {
    activeMovieSourceSession?.controller.abort();
    activeMovieSourceSession = null;
    movieDetailRequestId += 1;
};

// 源站简介常带 HTML 标签和实体；用惰性的 DOMParser 取纯文本（不执行脚本、不加载图片），再由调用方转义
function htmlToPlainText(html) {
    const value = String(html || '');
    if (!value) return '';
    try {
        return (new DOMParser().parseFromString(value, 'text/html').body.textContent || '').replace(/\s+/g, ' ').trim();
    } catch (error) {
        return value.replace(/<[^>]*>?/g, ' ').replace(/\s+/g, ' ').trim();
    }
}

// 显示详情 - 修改为支持自定义API
async function showDetails(id, vod_name, sourceCode) {
    // 强化的密码保护校验
    if (!requireAppAuth()) return;
    if (!id) {
        showToast('视频ID无效', 'error');
        return;
    }

    const { session, isNew } = createMovieSourceSession(id, vod_name, sourceCode);
    const entry = session.entries[session.selectedIndex];
    const requestId = ++movieDetailRequestId;
    const originalItem = currentSearchResults.find(item =>
        item.source_code === sourceCode && String(item.vod_id) === String(id));
    currentEpisodeNames = [];
    currentVideoMeta = normalizeVideoMeta(session.year || originalItem?.vod_year || '', originalItem?.type_name || '');
    const modal = document.getElementById('modal');
    const modalTitle = document.getElementById('modalTitle');
    const modalContent = document.getElementById('modalContent');
    modalTitle.textContent = `${vod_name || '未知视频'} (${entry.name})`;
    const existingPanel = document.getElementById('movieSourcePanel');
    if (!isNew && existingPanel) {
        refreshMovieSourcePanel(session);
        let detailBody = document.getElementById('movieDetailBody');
        if (!detailBody) {
            detailBody = document.createElement('div');
            detailBody.id = 'movieDetailBody';
            detailBody.className = 'text-center py-8 text-gray-400';
            modalContent.appendChild(detailBody);
        }
        detailBody.innerHTML = '正在获取影片详情...';
    } else {
        modalContent.innerHTML = `${renderMovieSourcePanel(session)}
        <div id="movieDetailBody" class="text-center py-8 text-gray-400">正在获取影片详情...</div>`;
    }
    modal.classList.remove('hidden');
    currentVideoTitle = vod_name || '未知视频';
    if (isNew) startMovieSourceChecks(session);

    try {
        const data = await loadMovieSourceDetail(session, entry);
        if (activeMovieSourceSession !== session || requestId !== movieDetailRequestId) return;
        const detailBody = document.getElementById('movieDetailBody');

        if (data.episodes && data.episodes.length > 0) {
            // 构建详情信息HTML
            let detailInfoHtml = '';
            if (data.videoInfo) {
                // Prepare description text, strip HTML and trim whitespace
                const descriptionText = escapeHtmlAttr(htmlToPlainText(data.videoInfo.desc));

                // Check if there's any actual grid content
                const hasGridContent = data.videoInfo.type || data.videoInfo.year || data.videoInfo.area || data.videoInfo.director || data.videoInfo.actor || data.videoInfo.remarks;

                if (hasGridContent || descriptionText) { // Only build if there's something to show
                    detailInfoHtml = `
                <div class="modal-detail-info">
                    ${hasGridContent ? `
                    <div class="detail-grid">
                        ${data.videoInfo.type ? `<div class="detail-item"><span class="detail-label">类型:</span> <span class="detail-value">${escapeHtmlAttr(htmlToPlainText(data.videoInfo.type))}</span></div>` : ''}
                        ${data.videoInfo.year ? `<div class="detail-item"><span class="detail-label">年份:</span> <span class="detail-value">${escapeHtmlAttr(htmlToPlainText(data.videoInfo.year))}</span></div>` : ''}
                        ${data.videoInfo.area ? `<div class="detail-item"><span class="detail-label">地区:</span> <span class="detail-value">${escapeHtmlAttr(htmlToPlainText(data.videoInfo.area))}</span></div>` : ''}
                        ${data.videoInfo.director ? `<div class="detail-item"><span class="detail-label">导演:</span> <span class="detail-value">${escapeHtmlAttr(htmlToPlainText(data.videoInfo.director))}</span></div>` : ''}
                        ${data.videoInfo.actor ? `<div class="detail-item"><span class="detail-label">主演:</span> <span class="detail-value">${escapeHtmlAttr(htmlToPlainText(data.videoInfo.actor))}</span></div>` : ''}
                        ${data.videoInfo.remarks ? `<div class="detail-item"><span class="detail-label">备注:</span> <span class="detail-value">${escapeHtmlAttr(htmlToPlainText(data.videoInfo.remarks))}</span></div>` : ''}
                    </div>` : ''}
                    ${descriptionText ? `
                    <div class="detail-desc">
                        <p class="detail-label">简介:</p>
                        <p class="detail-desc-content">${descriptionText}</p>
                    </div>` : ''}
                </div>
                `;
                }
            }

            currentEpisodes = data.episodes;
            currentEpisodeNames = Array.isArray(data.episodeNames) ? data.episodeNames : [];
            const detailMeta = normalizeVideoMeta(data.videoInfo?.year || '', data.videoInfo?.type || '');
            const searchMeta = normalizeVideoMeta(session.year || originalItem?.vod_year || '', originalItem?.type_name || '');
            currentVideoMeta = {
                year: detailMeta.year || searchMeta.year || '',
                kind: detailMeta.kind || searchMeta.kind || ''
            };
            localStorage.setItem('currentEpisodeNames', JSON.stringify(currentEpisodeNames));
            window.EpisodeContext?.write({source:sourceCode, id, episodes:data.episodes, episodeNames:currentEpisodeNames});
            currentEpisodeIndex = 0;

            detailBody.innerHTML = `
                ${detailInfoHtml}
                <div class="flex flex-wrap items-center justify-between mb-4 gap-2">
                    <div class="flex items-center gap-2">
                        <button id="episodeOrderToggle" onclick="toggleEpisodeOrder(${inlineJsArg(sourceCode)}, ${inlineJsArg(id)})" 
                                class="px-3 py-1.5 bg-[#333] hover:bg-[#444] border border-[#444] rounded text-sm transition-colors flex items-center gap-1">
                            <svg class="w-4 h-4 transform ${episodesReversed ? 'rotate-180' : ''}" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 14l-7 7m0 0l-7-7m7 7V3"></path>
                            </svg>
                            <span>${episodesReversed ? '正序排列' : '倒序排列'}</span>
                        </button>
                        <span class="text-gray-400 text-sm">共 ${data.episodes.length} 集</span>
                    </div>
                    <button onclick="copyLinks()" class="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded text-sm transition-colors">
                        复制链接
                    </button>
                </div>
                <div id="episodesGrid" class="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2">
                    ${renderEpisodes(vod_name, sourceCode, id)}
                </div>
            `;
        } else {
            detailBody.innerHTML = `
                <div class="text-center py-8">
                    <div class="text-red-400 mb-2">❌ 未找到播放资源</div>
                    <div class="text-gray-500 text-sm">该视频可能暂时无法播放，请尝试其他视频</div>
                </div>
            `;
        }

    } catch (error) {
        if (activeMovieSourceSession !== session || requestId !== movieDetailRequestId) return;
        console.error('获取详情错误:', error);
        document.getElementById('movieDetailBody').innerHTML =
            '<div class="text-center py-8 text-red-400">获取详情失败，请选择其他资源或稍后重试</div>';
    }
}

// 播放视频：直接跳转到 player.html，避免 watch.html 中间跳转延迟
function playVideo(url, vod_name, sourceCode, episodeIndex = 0, vodId = '', meta = null) {
    // 强化的密码保护校验
    if (!requireAppAuth()) return;

    // 获取当前路径作为返回页面
    const currentPath = window.location.href;

    // 直接构建播放页面URL（与 quick-play.js 保持一致，避免 watch.html 中转等待）
    const playerUrlObj = new URL(resolveAppPagePath('player.html'), window.location.origin);
    playerUrlObj.searchParams.set('id', vodId || '');
    playerUrlObj.searchParams.set('source', sourceCode || '');
    playerUrlObj.searchParams.set('url', url || '');
    playerUrlObj.searchParams.set('index', String(episodeIndex));
    playerUrlObj.searchParams.set('title', vod_name || '');
    playerUrlObj.searchParams.set('returnUrl', currentPath);

    const metaInfo = meta && typeof meta === 'object' ? meta : {};
    const resolvedYear = metaInfo.year !== undefined
        ? (normalizeVideoMeta(metaInfo.year, '').year || String(metaInfo.year || '').trim())
        : (currentVideoMeta?.year || '');
    const resolvedKind = metaInfo.kind !== undefined
        ? String(metaInfo.kind || '').trim()
        : (currentVideoMeta?.kind || '');
    const resolvedEpisodeName = metaInfo.episodeName !== undefined
        ? String(metaInfo.episodeName || '').trim()
        : String(currentEpisodeNames?.[episodeIndex] || '').trim();
    if (resolvedYear) playerUrlObj.searchParams.set('year', resolvedYear);
    if (resolvedKind) playerUrlObj.searchParams.set('kind', resolvedKind);
    if (resolvedEpisodeName) playerUrlObj.searchParams.set('episodeName', resolvedEpisodeName);

    // 保存当前状态到localStorage
    try {
        localStorage.setItem('currentVideoTitle', vod_name || '未知视频');
        localStorage.setItem('currentEpisodes', JSON.stringify(currentEpisodes));
        localStorage.setItem('currentEpisodeIndex', episodeIndex);
        localStorage.setItem('currentSourceCode', sourceCode || '');
        localStorage.setItem('lastPlayTime', Date.now());
        localStorage.setItem('lastSearchPage', currentPath);
        localStorage.setItem('lastPageUrl', currentPath);  // 确保保存返回页面URL
        if (currentPath.includes('/s=') || currentPath.includes('?s=')) {
            localStorage.setItem('cameFromSearch', 'true');
            localStorage.setItem('searchPageUrl', currentPath);
        }
    } catch (e) {
        console.error('保存播放状态失败:', e);
    }

    // 在当前标签页中打开播放页面
    window.location.href = playerUrlObj.toString();
}

// 辅助函数用于渲染剧集按钮（使用当前的排序状态）
function renderEpisodes(vodName, sourceCode, vodId) {
    const episodes = episodesReversed ? [...currentEpisodes].reverse() : currentEpisodes;
    return episodes.map((episode, index) => {
        // 根据倒序状态计算真实的剧集索引
        const realIndex = episodesReversed ? currentEpisodes.length - 1 - index : index;
        return `
            <button id="episode-${realIndex}" onclick="playVideo(${inlineJsArg(episode)}, ${inlineJsArg(vodName)}, ${inlineJsArg(sourceCode)}, ${realIndex}, ${inlineJsArg(vodId)})" 
                    class="px-4 py-2 bg-[#222] hover:bg-[#333] border border-[#333] rounded-lg transition-colors text-center episode-btn">
                ${realIndex + 1}
            </button>
        `;
    }).join('');
}

// 复制视频链接到剪贴板
function copyLinks() {
    const episodes = episodesReversed ? [...currentEpisodes].reverse() : currentEpisodes;
    const linkList = episodes.join('\r\n');
    const fallbackCopy = () => {
        const textarea = document.createElement('textarea');
        textarea.value = linkList;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.left = '-9999px';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        textarea.setSelectionRange?.(0, linkList.length);
        let copied = false;
        try {
            copied = Boolean(document.execCommand('copy'));
        } catch {
            copied = false;
        } finally {
            textarea.parentNode?.removeChild(textarea);
        }
        showToast(copied ? '播放链接已复制' : '复制失败，请检查浏览器权限', copied ? 'success' : 'error');
    };
    if (navigator?.clipboard?.writeText) {
        navigator.clipboard.writeText(linkList).then(() => {
            showToast('播放链接已复制', 'success');
        }).catch(fallbackCopy);
    } else {
        fallbackCopy();
    }
}

// 切换排序状态的函数
function toggleEpisodeOrder(sourceCode, vodId) {
    episodesReversed = !episodesReversed;
    // 重新渲染剧集区域，使用 currentVideoTitle 作为视频标题
    const episodesGrid = document.getElementById('episodesGrid');
    if (episodesGrid) {
        episodesGrid.innerHTML = renderEpisodes(currentVideoTitle, sourceCode, vodId);
    }

    // 更新按钮文本和箭头方向
    const toggleBtn = document.getElementById('episodeOrderToggle');
    if (toggleBtn) {
        toggleBtn.querySelector('span').textContent = episodesReversed ? '正序排列' : '倒序排列';
        const arrowIcon = toggleBtn.querySelector('svg');
        if (arrowIcon) {
            arrowIcon.style.transform = episodesReversed ? 'rotate(180deg)' : 'rotate(0deg)';
        }
    }
}

const CONFIG_IMPORT_TIMEOUT_MS = 15000;
const CONFIG_IMPORT_MAX_BYTES = 10 * 1024 * 1024;

function getUtf8ByteLength(text) {
    if (typeof TextEncoder === 'function') {
        return new TextEncoder().encode(text).byteLength;
    }
    if (typeof Blob === 'function') {
        return new Blob([text]).size;
    }
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code <= 0x7f) bytes += 1;
        else if (code <= 0x7ff) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i++; }
        else bytes += 3;
    }
    return bytes;
}

async function readResponseTextWithLimit(response, maxBytes = CONFIG_IMPORT_MAX_BYTES) {
    const contentLengthHeader = response.headers?.get?.('content-length');
    if (contentLengthHeader) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
            throw new Error('配置文件大小超过 10MB');
        }
    }
    const reader = response.body?.getReader?.();
    if (reader) {
        const chunks = [];
        let total = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
                total += chunk.byteLength;
                if (total > maxBytes) {
                    try { await reader.cancel(); } catch { /* ignore */ }
                    throw new Error('配置文件大小超过 10MB');
                }
                chunks.push(chunk);
            }
        } finally {
            try { reader.releaseLock?.(); } catch { /* ignore */ }
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
        }
        if (typeof TextDecoder === 'function') {
            return new TextDecoder('utf-8').decode(merged);
        }
        let out = '';
        for (let i = 0; i < merged.length; i += 0x8000) {
            out += String.fromCharCode(...merged.subarray(i, i + 0x8000));
        }
        return decodeURIComponent(escape(out));
    }
    const text = await response.text();
    if (getUtf8ByteLength(text) > maxBytes) {
        throw new Error('配置文件大小超过 10MB');
    }
    return text;
}

// 从URL导入配置
async function importConfigFromUrl() {
    // 创建模态框元素
    let modal = document.getElementById('importUrlModal');
    if (modal) {
        modal._cancelImport?.();
        if (modal.parentNode) modal.parentNode.removeChild(modal);
    }

    modal = document.createElement('div');
    modal.id = 'importUrlModal';
    modal.className = 'fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-40';

    modal.innerHTML = `
        <div class="bg-[#191919] rounded-lg p-6 max-w-md w-full max-h-[90vh] overflow-y-auto relative">
            <button id="closeUrlModal" type="button" class="absolute top-4 right-4 text-gray-400 hover:text-white text-xl" aria-label="关闭导入弹窗">&times;</button>
            
            <h3 class="text-xl font-bold mb-4">从URL导入配置</h3>
            
            <div class="mb-4">
                <input type="text" id="configUrl" placeholder="输入配置文件URL" 
                       class="w-full px-3 py-2 bg-[#222] border border-[#333] rounded-lg text-white focus:outline-none focus:ring-1 focus:ring-blue-500">
            </div>
            <p id="urlImportStatus" class="text-xs text-gray-400 mb-3 hidden" aria-live="polite"></p>
            
            <div class="flex justify-end space-x-2">
                <button id="confirmUrlImport" type="button" class="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded">导入</button>
                <button id="cancelUrlImport" type="button" class="bg-[#444] hover:bg-[#555] text-white px-4 py-2 rounded">取消</button>
            </div>
        </div>`;

    document.body.appendChild(modal);

    let activeController = null;
    let activeTimeoutId = null;
    let modalClosed = false;

    const abortActiveRequest = () => {
        if (activeTimeoutId !== null) {
            clearTimeout(activeTimeoutId);
            activeTimeoutId = null;
        }
        if (activeController) {
            const controller = activeController;
            activeController = null;
            controller.abort();
        }
    };

    const removeModal = () => {
        modalClosed = true;
        abortActiveRequest();
        if (modal.parentNode) modal.parentNode.removeChild(modal);
    };

    modal._cancelImport = () => {
        modalClosed = true;
        abortActiveRequest();
    };

    const confirmBtn = document.getElementById('confirmUrlImport');
    const configUrlInput = document.getElementById('configUrl');
    const statusEl = document.getElementById('urlImportStatus');
    configUrlInput?.addEventListener?.('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing) {
            event.preventDefault?.();
            confirmBtn?.click?.();
        }
    });
    configUrlInput?.focus?.();
    const setBusyState = (busy) => {
        if (confirmBtn) {
            confirmBtn.disabled = busy;
            confirmBtn.textContent = busy ? '导入中…' : '导入';
        }
        if (statusEl) {
            statusEl.textContent = busy ? '正在从URL导入配置...' : '';
            statusEl.classList?.toggle?.('hidden', !busy);
        }
    };

    // 关闭按钮事件
    document.getElementById('closeUrlModal').addEventListener('click', removeModal);

    // 取消按钮事件
    document.getElementById('cancelUrlImport').addEventListener('click', removeModal);

    // 确认导入按钮事件
    confirmBtn.addEventListener('click', async () => {
        if (activeController) return;
        const url = document.getElementById('configUrl').value.trim();
        if (!url) {
            showToast('请输入配置文件URL', 'warning');
            return;
        }

        // 验证URL格式
        try {
            const urlObj = new URL(url);
            if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
                showToast('URL必须以http://或https://开头', 'warning');
                return;
            }
        } catch (e) {
            showToast('URL格式不正确', 'warning');
            return;
        }

        const controller = new AbortController();
        let timedOut = false;
        activeController = controller;
        const isRequestCancelled = () => modalClosed || controller.signal.aborted || modal.isConnected === false || !modal.parentNode;
        activeTimeoutId = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, CONFIG_IMPORT_TIMEOUT_MS);

        setBusyState(true);

        try {
            // 获取配置文件 - 直接请求URL（带超时、取消与 10 MiB 上限保护）
            const response = await fetch(url, {
                mode: 'cors',
                headers: {
                    'Accept': 'application/json'
                },
                signal: controller.signal
            });
            if (isRequestCancelled()) return;
            if (!response.ok) throw '获取配置文件失败';

            const rawText = await readResponseTextWithLimit(response, CONFIG_IMPORT_MAX_BYTES);
            if (isRequestCancelled()) return;

            // GitHub raw 等地址把 .json 当作 text/plain 返回，所以按内容解析，不看 Content-Type
            let config;
            try {
                config = JSON.parse(rawText);
            } catch (parseError) {
                throw '响应不是有效的JSON格式';
            }
            if (isRequestCancelled()) return;
            await importConfigPayload(config, {
                isCancelled: isRequestCancelled,
                beforeReloadPrompt: () => {
                    removeModal();
                    document.getElementById('showImportBoxModal')?.remove?.();
                }
            });
        } catch (error) {
            if (timedOut) {
                showToast('从URL导入配置出错 (请求超时)', 'error');
                return;
            }
            if (isRequestCancelled() || error?.name === 'AbortError') {
                return;
            }
            const message = typeof error === 'string' ? error : (error?.message || '导入配置失败');
            showToast(`从URL导入配置出错 (${message})`, 'error');
        } finally {
            if (activeTimeoutId !== null && activeController === controller) {
                clearTimeout(activeTimeoutId);
                activeTimeoutId = null;
            }
            if (activeController === controller) {
                activeController = null;
            }
            if (!modalClosed && modal.parentNode) {
                setBusyState(false);
            }
        }
    });

    // 点击模态框外部关闭
    modal.addEventListener('click', (e) => {
        if (e.target === modal) {
            removeModal();
        }
    });
}

async function importConfigPayload(config, options = {}) {
    const result = await validateAndMigrateConfig(config);
    if (options.isCancelled?.()) return false;
    applyConfigData(result.data);
    options.beforeReloadPrompt?.();
    const migrationText = result.migrationMessages.length > 0
        ? `（${result.migrationMessages.join('；')}）`
        : '';
    const message = `配置文件导入成功${migrationText}`;
    if (typeof window.showImportReloadCountdown === 'function') {
        window.showImportReloadCountdown(message, () => window.location.reload());
    } else {
        showToast(`${message}，3 秒后自动刷新本页面。`, 'success');
        setTimeout(() => {
            window.location.reload();
        }, 3000);
    }
    return true;
}

// 配置文件导入功能
async function importConfig() {
    showImportBox(async (file) => {
        if (!file) return false;
        try {
            // 检查文件类型（扩展名转小写以兼容 .JSON）
            const fileName = typeof file.name === 'string' ? file.name.toLowerCase() : '';
            if (!(file.type === 'application/json' || fileName.endsWith('.json'))) throw '文件类型不正确';

            // 检查文件大小
            if (file.size > 1024 * 1024 * 10) throw new Error('文件大小超过 10MB');

            // 读取文件内容
            const content = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result);
                reader.onerror = () => reject('文件读取失败');
                reader.readAsText(file);
            });

            const config = JSON.parse(content);
            await importConfigPayload(config, {
                beforeReloadPrompt: () => {
                    document.getElementById('showImportBoxModal')?.remove?.();
                }
            });
            return true;
        } catch (error) {
            const message = typeof error === 'string' ? error : (error?.message || '配置文件格式错误');
            showToast(`配置文件读取出错 (${message})`, 'error');
            return false;
        }
    });
}

// 配置文件导出功能
async function exportConfig() {
    try {
        const config = await buildConfigExport();
        saveStringAsFile(JSON.stringify(config), 'LibreTV-Settings_' + config.time + '.json');
    } catch (error) {
        console.error('导出配置失败:', error);
        showToast(`导出配置失败：${error?.message || '请稍后重试'}`, 'error');
    }
}

// 将字符串保存为文件
function saveStringAsFile(content, fileName) {
    const safeName = String(fileName || 'LibreTV-Settings.json');
    const mimeType = /\.json$/i.test(safeName) ? 'application/json' : 'text/plain';
    if (window.LibreTVApp && typeof window.LibreTVApp.saveFile === 'function') {
        try {
            if (window.LibreTVApp.saveFile(safeName, mimeType, String(content ?? '')) === true) {
                return;
            }
        } catch {
            // 桥接调用失败时回退到浏览器 Blob 下载
        }
    }
    // 创建Blob对象并指定类型
    const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
    // 生成临时URL
    const url = window.URL.createObjectURL(blob);
    // 创建<a>标签并触发下载
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    // 清理临时对象（延迟释放，防止 Safari/Firefox 提前取消大配置下载）
    document.body.removeChild(a);
    setTimeout(() => window.URL.revokeObjectURL(url), 1000);
}

window.getSearchableApiIds = getSearchableApiIds;
window.getSelectedAdultApiIds = getSelectedAdultApiIds;
window.shouldShowAdultRecommendTag = shouldShowAdultRecommendTag;
window.filterYellowContentResults = filterYellowContentResults;
window.matchesYellowContent = matchesYellowContent;
window.getResultTypeLabel = getResultTypeLabel;

// 移除Node.js的require语句，因为这是在浏览器环境中运行的

// A merged card lists every version its sources offer (HD · TC), best first.
function searchCardVersionText(group) {
    if (group.length === 1 || !window.LibreExperience?.versionLabels) return group[0]?.vod_remarks || '';
    const labels = LibreExperience.versionLabels(group);
    return labels.length > 3 ? `${labels.slice(0, 3).join(' · ')} 等` : labels.join(' · ');
}

function quickPlaySearchResult(keyOrIndex, details = false) {
    const group = resolveSearchGroup(keyOrIndex);
    if (!group?.length) return;
    const item = group[0];
    if (details && group.length === 1) return showDetails(item.vod_id, item.vod_name, item.source_code);
    if (details) return showGroupedSearchSources(keyOrIndex);
    const request = QuickPlay.logic.identity(item);
    QuickPlay.open(group.length > 1 ? request : {...request, id: String(item.vod_id), source: item.source_code});
}

function showGroupedSearchSources(keyOrIndex) {
    const group = resolveSearchGroup(keyOrIndex);
    if (!group) return;
    const modal = document.getElementById('modal');
    document.getElementById('modalTitle').textContent = group[0].vod_name || '选择资源';
    const content = document.getElementById('modalContent');
    content.replaceChildren();
    const heading = document.createElement('p');
    heading.textContent = `找到 ${group.length} 个来源，点击查看该来源详情或直接点影片卡片播放`;
    content.appendChild(heading);
    // 清晰的版本排前面；同一版本再按资源站体检和实际播放表现排序
    const order = window.SourceAutopilot ? window.SourceAutopilot.rank(group.map(item => item.source_code)) : [];
    const rank = item => Math.floor(window.LibreExperience?.versionRank?.(item) ?? 3);
    const orderIndex = id => {
        const idx = order.indexOf(id);
        return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
    };
    const ranked = [...group].sort((a, b) => rank(b) - rank(a) || orderIndex(a.source_code) - orderIndex(b.source_code));
    ranked.forEach(item => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'grouped-source-button';
        const name = document.createElement('span');
        name.textContent = item.source_name || item.source_code || '资源';
        button.appendChild(name);
        const version = window.LibreExperience?.versionLabel?.(item) || '';
        if (version) {
            const tag = document.createElement('span');
            tag.className = `grouped-source-version${rank(item) <= 1 ? ' is-low' : ''}`;
            tag.textContent = version;
            button.appendChild(tag);
        }
        button.onclick = () => showDetails(item.vod_id, item.vod_name, item.source_code);
        content.appendChild(button);
    });
    modal.classList.remove('hidden');
}

function saveSearchResultForLater(keyOrIndex) {
    const group = resolveSearchGroup(keyOrIndex);
    if (!group?.length) return;
    const item = group[0];
    LibreExperience.addWatchLater({...QuickPlay.logic.identity(item), ...(group.length === 1 ? {source:item.source_code, id:item.vod_id} : {})});
    window.renderWatchLater?.();
    showToast('已加入稍后看', 'success');
}
