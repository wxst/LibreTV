const CONFIG_EXPORT_VERSION = '2.0.0';
const CONFIG_SCHEMA_NAME = 'LibreTV-Settings';
const CONFIG_STORAGE_KEYS = [
    'selectedAPIs',
    'customAPIs',
    'yellowFilterEnabled',
    'adFilteringEnabled',
    'doubanEnabled',
    'hasInitializedDefaults',
    'defaultApiMigrationVersion',
    'viewingHistory',
    'videoSearchHistory',
    'firstRunGuideSeen',
    'sourceHealthReport',
    'sourceHealthCheckedAt',
    'watchLaterV1',
    'userMovieTags',
    'userTvTags',
    'doubanFilterV1',
    'autoplayEnabled',
    'danmakuMode',
    'videoEnhanceMode',
    'libretvPlaybackRate',
    'libretvSkipMarks',
    'sourceAutopilotV1',
    'sourceHealthHistoryV1',
    'sourcePlaybackQualityV1',
    'sourceBenchmarkV1',
    'sourceHostsV1'
];

// 严格校验历史记录播放链接：仅允许相对路径或同源 http(s) 的 player.html / watch.html
function sanitizeHistoryUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('\\') || /[\u0000-\u001f\u007f]/.test(trimmed) || /^[\\/]\\/.test(trimmed)) {
        return '';
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
        return '';
    }
    const isAbsolute = /^https?:\/\//i.test(trimmed);
    const hasWindowOrigin = typeof window !== 'undefined' && window.location && /^https?:\/\//i.test(window.location.origin);
    if (isAbsolute && !hasWindowOrigin) {
        return '';
    }
    const baseOrigin = hasWindowOrigin ? window.location.origin : 'http://localhost';
    try {
        const parsed = new URL(trimmed, baseOrigin);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
        if (parsed.origin !== baseOrigin || parsed.username || parsed.password) return '';
        const appBase = typeof window !== 'undefined' && typeof window.SourceUtils?.getAppBasePath === 'function'
            ? window.SourceUtils.getAppBasePath()
            : '/';
        const normalizedPath = parsed.pathname;
        const isRootPlayerPath = /^\/(?:player|watch)\.html$/i.test(normalizedPath);
        const isSubpathPlayerPath = appBase !== '/'
            && normalizedPath.toLowerCase().startsWith(appBase.toLowerCase())
            && /^(?:player|watch)\.html$/i.test(normalizedPath.slice(appBase.length));
        if (!isRootPlayerPath && !isSubpathPlayerPath) return '';
        if (isAbsolute) {
            return `${parsed.origin}${parsed.pathname}${parsed.search}${parsed.hash}`;
        }
        const pathPart = trimmed.startsWith('/') ? parsed.pathname : parsed.pathname.slice(1);
        return `${pathPart}${parsed.search}${parsed.hash}`;
    } catch {
        return '';
    }
}

// 导入时按类型检查：格式不对的项跳过，不写进本地存储（否则页面读取时会出错）
const isText = value => typeof value === 'string';
const isBoolean = value => typeof value === 'boolean';
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value);
const isDateString = value => isText(value) && value.trim().length > 0 && !Number.isNaN(Date.parse(value));
const isNonEmptyString = value => isText(value) && value.trim().length > 0 && value.length <= 128;
const isHttpUrlWithHost = value => {
    if (!isText(value)) return false;
    const trimmed = value.trim();
    if (!/^https?:\/\/.+/i.test(trimmed)) return false;
    try {
        const parsed = new URL(trimmed);
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
    } catch {
        return false;
    }
};
const DANMAKU_MODE_VALUES = new Set(['off', 'light', 'normal', 'dense', 'full']);
const VIDEO_ENHANCE_MODE_VALUES = new Set(['off', 'standard', 'sharp', 'restore']);

const isSkipMarkEntry = entry => isPlainObject(entry) &&
    (entry.enabled === undefined || isBoolean(entry.enabled)) &&
    (entry.intro === undefined || (isFiniteNumber(entry.intro) && entry.intro >= 0)) &&
    (entry.outro === undefined || (isFiniteNumber(entry.outro) && entry.outro >= 0)) &&
    (entry.savedAt === undefined || isFiniteNumber(entry.savedAt));

const CONFIG_RAW_SHAPES = {
    defaultApiMigrationVersion: isNonEmptyString,
    firstRunGuideSeen: isNonEmptyString,
    sourceHealthCheckedAt: isDateString,
    danmakuMode: value => DANMAKU_MODE_VALUES.has(value),
    videoEnhanceMode: value => VIDEO_ENHANCE_MODE_VALUES.has(value),
    libretvPlaybackRate: value => {
        if (!isText(value) || !value.trim()) return false;
        const rate = Number(value);
        return Number.isFinite(rate) && rate >= 0.5 && rate <= 4;
    }
};

const CONFIG_SHAPES = {
    selectedAPIs: value => Array.isArray(value) && value.every(isText),
    customAPIs: value => Array.isArray(value) && value.every(api => isPlainObject(api) &&
        isHttpUrlWithHost(api.url) && (api.name === undefined || isText(api.name)) &&
        (api.detail === undefined || api.detail === '' || isHttpUrlWithHost(api.detail)) &&
        (api.isAdult === undefined || isBoolean(api.isAdult))),
    yellowFilterEnabled: isBoolean,
    adFilteringEnabled: isBoolean,
    doubanEnabled: isBoolean,
    hasInitializedDefaults: isBoolean,
    autoplayEnabled: isBoolean,
    viewingHistory: value => Array.isArray(value) && value.every(item => isPlainObject(item) &&
        isText(item.url) && Boolean(sanitizeHistoryUrl(item.url)) &&
        (item.episodeIndex === undefined || (Number.isInteger(item.episodeIndex) && item.episodeIndex >= 0))),
    videoSearchHistory: value => Array.isArray(value) && value.every(item =>
        isText(item) || (isPlainObject(item) && isText(item.text) && (item.timestamp === undefined || isFiniteNumber(item.timestamp)))),
    watchLaterV1: value => Array.isArray(value) && value.every(item => isPlainObject(item) && isText(item.title)),
    userMovieTags: value => Array.isArray(value) && value.every(isText),
    userTvTags: value => Array.isArray(value) && value.every(isText),
    doubanFilterV1: value => isPlainObject(value) &&
        (value.open === undefined || isBoolean(value.open)) &&
        (value.movie === undefined || isPlainObject(value.movie)) &&
        (value.tv === undefined || isPlainObject(value.tv)),
    libretvSkipMarks: value => isPlainObject(value) && Object.values(value).every(isSkipMarkEntry),
    sourceHealthReport: value => isPlainObject(value) &&
        Array.isArray(value.sources) && value.sources.every(isPlainObject) &&
        (value.checkedAt === undefined || isDateString(value.checkedAt)) &&
        (value.summary === undefined || isPlainObject(value.summary)) &&
        (value.failedSourceIds === undefined || (Array.isArray(value.failedSourceIds) && value.failedSourceIds.every(isText))) &&
        (value.disabledSourceIds === undefined || (Array.isArray(value.disabledSourceIds) && value.disabledSourceIds.every(isText))),
    sourceAutopilotV1: value => isPlainObject(value) &&
        (value.kept === undefined || isPlainObject(value.kept)) &&
        (value.suggestions === undefined || (Array.isArray(value.suggestions) && value.suggestions.every(isText))),
    sourceHealthHistoryV1: value => isPlainObject(value) &&
        Object.values(value).every(entries => Array.isArray(entries) && entries.every(isPlainObject)),
    sourcePlaybackQualityV1: value => isPlainObject(value) &&
        Object.values(value).every(entries => Array.isArray(entries) && entries.every(isPlainObject)),
    sourceBenchmarkV1: value => isPlainObject(value) &&
        (value.at === undefined || isFiniteNumber(value.at)) &&
        (value.light === undefined || isBoolean(value.light)) &&
        (value.mode === undefined || isText(value.mode)) &&
        (value.results === undefined || (isPlainObject(value.results) && Object.values(value.results).every(isPlainObject))) &&
        (value.undo === undefined || value.undo === null || (isPlainObject(value.undo) && (value.undo.selected === undefined || (Array.isArray(value.undo.selected) && value.undo.selected.every(isText))))),
    sourceHostsV1: value => isPlainObject(value) &&
        Object.entries(value).every(([key, at]) =>
            /^(?:cdn|image):[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(key) &&
            isFiniteNumber(at) && at >= 0)
};

const CONFIG_MAX_DOUBAN_TAG_LENGTH = 24;

function sanitizeTagString(value) {
    return String(value ?? '')
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .trim()
        .slice(0, CONFIG_MAX_DOUBAN_TAG_LENGTH);
}

function sanitizeTagList(value) {
    const seen = new Set();
    return value
        .map(sanitizeTagString)
        .filter(tag => {
            if (!tag) return false;
            const key = tag.toLowerCase();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
}

function isValidConfigValue(key, text) {
    if (typeof text !== 'string') return false;
    const rawCheck = CONFIG_RAW_SHAPES[key];
    if (rawCheck) return rawCheck(text);
    const check = CONFIG_SHAPES[key];
    if (!check) return false;
    try { return check(JSON.parse(text)); } catch { return false; }
}

const allowedKeys = new Set(CONFIG_STORAGE_KEYS);

function getConfigHash(data) {
    const payload = JSON.stringify(data || {});
    if (typeof sha256 === 'function') {
        return sha256(payload);
    }
    if (typeof window !== 'undefined' && typeof window._jsSha256 === 'function') {
        return window._jsSha256(payload);
    }
    throw new Error('No SHA-256 implementation available.');
}

function collectConfigData(storage = localStorage) {
    const data = {};
    CONFIG_STORAGE_KEYS.forEach(key => {
        const value = storage.getItem(key);
        if (value !== null) {
            data[key] = value;
        }
    });
    return data;
}

async function buildConfigExport(storage = localStorage) {
    const time = Date.now().toString();
    const data = collectConfigData(storage);
    return {
        name: CONFIG_SCHEMA_NAME,
        version: CONFIG_EXPORT_VERSION,
        cfgVer: CONFIG_EXPORT_VERSION,
        appVersion: window.SITE_CONFIG?.version || '',
        exportedAt: new Date(Number(time)).toISOString(),
        time,
        data,
        hash: await getConfigHash(data)
    };
}

async function validateAndMigrateConfig(config) {
    if (!config || config.name !== CONFIG_SCHEMA_NAME || typeof config.data !== 'object' || !config.data) {
        throw new Error('配置文件格式不正确');
    }

    if (config.hash) {
        const dataHash = await getConfigHash(config.data);
        if (dataHash !== config.hash) {
            throw new Error('配置文件哈希值不匹配');
        }
    }

    const fromVersion = config.version || config.cfgVer || '1.0.0';
    const migrationMessages = [];
    const data = {};

    Object.entries(config.data).forEach(([key, value]) => {
        if (!allowedKeys.has(key)) return;
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        if (key === 'viewingHistory') {
            try {
                const parsed = JSON.parse(text);
                if (!Array.isArray(parsed)) {
                    migrationMessages.push('已跳过格式不正确的 viewingHistory');
                    return;
                }
                const sanitized = [];
                let dropped = 0;
                parsed.forEach(item => {
                    const safeUrl = item && typeof item === 'object' ? sanitizeHistoryUrl(item.url) : '';
                    const validIndex = item && (item.episodeIndex === undefined || (Number.isInteger(item.episodeIndex) && item.episodeIndex >= 0));
                    if (safeUrl && validIndex) {
                        sanitized.push({ ...item, url: safeUrl });
                    } else {
                        dropped += 1;
                    }
                });
                if (parsed.length > 0 && sanitized.length === 0) {
                    migrationMessages.push('已跳过格式不正确的 viewingHistory');
                } else {
                    if (dropped > 0) {
                        migrationMessages.push(`已过滤 ${dropped} 条无效的 viewingHistory 链接`);
                    }
                    data[key] = JSON.stringify(sanitized);
                }
            } catch {
                migrationMessages.push('已跳过格式不正确的 viewingHistory');
            }
            return;
        }
        if (isValidConfigValue(key, text)) {
            if (key === 'userMovieTags' || key === 'userTvTags') {
                data[key] = JSON.stringify(sanitizeTagList(JSON.parse(text)));
            } else {
                data[key] = text;
            }
        } else migrationMessages.push(`已跳过格式不正确的 ${key}`);
    });

    if (!config.version && config.cfgVer === '1.0.0') {
        migrationMessages.push('已从 1.0.0 配置迁移到 2.0.0');
    }

    if (!Object.prototype.hasOwnProperty.call(data, 'defaultApiMigrationVersion') && window.DEFAULT_API_MIGRATION_VERSION) {
        data.defaultApiMigrationVersion = window.DEFAULT_API_MIGRATION_VERSION;
        migrationMessages.push('已补齐默认源迁移标记');
    }

    if (!Object.prototype.hasOwnProperty.call(data, 'hasInitializedDefaults')) {
        data.hasInitializedDefaults = 'true';
        migrationMessages.push('已补齐默认初始化标记');
    }

    return {
        data,
        fromVersion,
        toVersion: CONFIG_EXPORT_VERSION,
        migrationMessages,
        importedKeys: Object.keys(data)
    };
}

function applyConfigData(data, storage = localStorage) {
    Object.entries(data || {}).forEach(([key, value]) => {
        if (allowedKeys.has(key)) {
            storage.setItem(key, String(value));
        }
    });
}

window.CONFIG_EXPORT_VERSION = CONFIG_EXPORT_VERSION;
window.CONFIG_STORAGE_KEYS = CONFIG_STORAGE_KEYS;
window.allowedKeys = allowedKeys;
window.collectConfigData = collectConfigData;
window.buildConfigExport = buildConfigExport;
window.validateAndMigrateConfig = validateAndMigrateConfig;
window.applyConfigData = applyConfigData;
window.isValidConfigValue = isValidConfigValue;
window.sanitizeHistoryUrl = sanitizeHistoryUrl;
