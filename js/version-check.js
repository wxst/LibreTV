const VERSION_FETCH_TIMEOUT_MS = 7000;
const VERSION_CACHE_KEY = 'libretvVersionCheckCacheV1';
const VERSION_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const VERSION_URL = {
    API: 'https://api.github.com/repos/wxst/LibreTV/contents/VERSION.txt?ref=main',
    RAW: 'https://raw.githubusercontent.com/wxst/LibreTV/main/VERSION.txt'
};

function readCachedLatestVersion(now = Date.now()) {
    try {
        if (typeof localStorage === 'undefined') return null;
        const raw = localStorage.getItem(VERSION_CACHE_KEY);
        if (!raw) return null;
        const cached = JSON.parse(raw);
        if (!cached || typeof cached !== 'object') return null;
        if (typeof cached.checkedAt !== 'number' || now - cached.checkedAt < 0 || now - cached.checkedAt >= VERSION_CACHE_TTL_MS) {
            return null;
        }
        return normalizeVersion(String(cached.latest || ''));
    } catch {
        return null;
    }
}

function writeCachedLatestVersion(latest, now = Date.now()) {
    try {
        if (typeof localStorage === 'undefined') return;
        localStorage.setItem(VERSION_CACHE_KEY, JSON.stringify({
            latest,
            checkedAt: now
        }));
    } catch {
        // 忽略存储不可用或配额已满错误
    }
}

// 获取版本信息
async function fetchVersion(url, errorMessage, options = {}) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), VERSION_FETCH_TIMEOUT_MS);
    try {
        const response = await fetch(url, {
            ...options,
            signal: controller.signal
        });
        if (!response.ok) {
            throw new Error(errorMessage);
        }
        return await response.text();
    } catch (error) {
        if (controller.signal.aborted) {
            throw new Error(`${errorMessage}（请求超时）`);
        }
        throw error;
    } finally {
        clearTimeout(timeoutId);
    }
}

function normalizeVersion(version) {
    const normalizedVersion = version.trim();
    if (!/^\d{12}$/.test(normalizedVersion)) {
        throw new Error('版本号格式无效');
    }
    return normalizedVersion;
}

function isStealthModeEnabled() {
    return Boolean(typeof window !== 'undefined' && window.__ENV__?.STEALTH_MODE);
}

function isPasswordModalActive() {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return false;
    const modal = document.getElementById('passwordModal');
    if (!modal) return false;
    if (modal.style?.display === 'flex') return true;
    if (modal.style?.display === 'none') return false;
    return Boolean(modal.classList && typeof modal.classList.contains === 'function' && !modal.classList.contains('hidden'));
}

function shouldSkipRemoteVersionCheck() {
    if (isStealthModeEnabled()) return true;
    if (isPasswordModalActive()) return true;
    if (typeof window !== 'undefined') {
        if (typeof window.isUiAuthBlocked === 'function') {
            return Boolean(window.isUiAuthBlocked());
        }
        if (typeof window.isPasswordRequired === 'function' && window.isPasswordRequired()) return true;
        if (typeof window.isPasswordProtected === 'function' && window.isPasswordProtected()
            && !(typeof window.isPasswordVerified === 'function' && window.isPasswordVerified())) {
            return true;
        }
        if (typeof window.isAuthReadyForApp === 'function' && !window.isAuthReadyForApp()) return true;
    }
    return false;
}

async function fetchLatestVersion() {
    if (shouldSkipRemoteVersionCheck()) {
        return null;
    }
    const cached = readCachedLatestVersion();
    if (cached !== null) {
        return cached;
    }

    try {
        const version = await fetchVersion(VERSION_URL.API, 'GitHub API 请求失败', {
            cache: 'no-store',
            headers: { Accept: 'application/vnd.github.raw+json' }
        });
        const normalized = normalizeVersion(version);
        writeCachedLatestVersion(normalized);
        return normalized;
    } catch (apiError) {
        console.warn('GitHub API 版本请求失败，尝试 Raw 回退');
        try {
            const version = await fetchVersion(VERSION_URL.RAW, 'GitHub Raw 请求失败', {
                cache: 'no-store'
            });
            const normalized = normalizeVersion(version);
            writeCachedLatestVersion(normalized);
            return normalized;
        } catch (rawError) {
            throw new Error('无法获取最新版本信息');
        }
    }
}

// 版本检查函数
async function checkForUpdates() {
    try {
        // 获取当前版本
        const versionPath = (typeof window !== 'undefined' && typeof window.SourceUtils?.resolveAppPath === 'function')
            ? window.SourceUtils.resolveAppPath('VERSION.txt')
            : '/VERSION.txt';
        const currentVersion = await fetchVersion(versionPath, '获取当前版本失败', {
            cache: 'no-store'
        });
        
        const cleanCurrentVersion = normalizeVersion(currentVersion);
        let cleanLatestVersion = null;
        if (!shouldSkipRemoteVersionCheck()) {
            try {
                cleanLatestVersion = await fetchLatestVersion();
            } catch (error) {
                console.warn('暂时无法检查最新版本');
            }
        }

        // 返回版本信息
        return {
            current: cleanCurrentVersion,
            latest: cleanLatestVersion,
            hasUpdate: cleanLatestVersion === null
                ? null
                : parseInt(cleanLatestVersion) > parseInt(cleanCurrentVersion),
            currentFormatted: formatVersion(cleanCurrentVersion),
            latestFormatted: cleanLatestVersion === null
                ? null
                : formatVersion(cleanLatestVersion)
        };
    } catch (error) {
        console.error('版本检测出错:', error);
        throw error;
    }
}

// 格式化版本号为可读形式 (yyyyMMddhhmm -> yyyy-MM-dd hh:mm)。
// 版本号记录的是 UTC 发布时间，这里换算成访问者所在时区显示。
function formatVersion(versionString) {
    // 检测版本字符串是否有效
    if (!versionString) {
        return '未知版本';
    }

    // 清理版本字符串（移除可能的空格或换行符）
    const cleanedString = versionString.trim();

    const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(cleanedString);
    if (match) {
        const [, year, month, day, hour, minute] = match.map(Number);
        const date = new Date(Date.UTC(year, month - 1, day, hour, minute));
        if (Number.isNaN(date.getTime())) return cleanedString;
        const pad = value => String(value).padStart(2, '0');
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }

    return cleanedString;
}

// 当前发布版本号（来自 js/config.js 的 SITE_CONFIG.version）
function currentReleaseVersion() {
    try {
        const version = typeof SITE_CONFIG !== 'undefined' ? String(SITE_CONFIG.version || '').trim() : '';
        return /^[0-9A-Za-z.\-]+$/.test(version) ? version : '';
    } catch (e) {
        return '';
    }
}

// 页脚版本文字：版本号 + 构建时间，例如 “v1.2.31（2026-10-27 14:00）”
function formatVersionLabel(formattedBuildTime) {
    const version = currentReleaseVersion();
    if (!version) return formattedBuildTime;
    return formattedBuildTime ? `v${version}（${formattedBuildTime}）` : `v${version}`;
}

// 创建错误版本信息元素
function createErrorVersionElement(errorMessage) {
    const errorElement = document.createElement('p');
    errorElement.className = 'text-gray-500 text-sm mt-1 text-center md:text-left';
    const version = currentReleaseVersion();
    errorElement.innerHTML = version
        ? `版本: v${version} <span class="text-amber-500">(版本检测失败)</span>`
        : `版本: <span class="text-amber-500">检测失败</span>`;
    errorElement.title = errorMessage;
    return errorElement;
}

// 添加版本信息到页脚
let versionFooterRendered = false;

function addVersionInfoToFooter() {
    if (versionFooterRendered) return;
    if (isStealthModeEnabled()) return;
    if (shouldSkipRemoteVersionCheck()) return;
    versionFooterRendered = true;
    checkForUpdates().then(result => {
        if (isStealthModeEnabled()) return;

        // 创建版本信息元素
        const versionElement = document.createElement('p');
        versionElement.className = 'text-gray-500 text-sm mt-1 text-center md:text-left';
        
        // 添加当前版本信息
        versionElement.innerHTML = `版本: ${formatVersionLabel(result.currentFormatted)}`;
        
        // 如果有更新，添加更新提示（语义化原生链接，支持键盘与 TV 遥控器激活）
        if (result.hasUpdate === true) {
            versionElement.innerHTML += ` <a href="https://github.com/wxst/LibreTV/releases" target="_blank" rel="noopener noreferrer" class="inline-flex items-center bg-red-600 text-white text-xs px-2 py-0.5 rounded-md ml-1 cursor-pointer animate-pulse font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-300">
                <svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3 mr-1" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z" />
                </svg>
                发现新版
            </a>`;
        } else if (result.hasUpdate === false) {
            // 如果没有更新，显示当前版本为最新版本
            versionElement.innerHTML = `版本: ${formatVersionLabel(result.currentFormatted)} <span class="text-green-500">(最新版本)</span>`;
        } else {
            versionElement.innerHTML += ' <span class="text-amber-500" title="暂时无法连接版本源">(更新检查不可用)</span>';
        }
        
        // 显示版本元素
        displayVersionElement(versionElement);
    }).catch(error => {
        if (isStealthModeEnabled()) return;
        console.error('版本检测出错:', error);
        // 创建错误版本信息元素并显示
        const errorElement = createErrorVersionElement(`错误信息: ${error.message}`);
        displayVersionElement(errorElement);
    });
}

// 在页脚显示版本元素的辅助函数
function displayVersionElement(element) {
    // 获取页脚元素
    const footerElement = document.querySelector('.footer p.text-gray-500.text-sm');
    if (footerElement) {
        // 在原版权信息后插入版本信息
        footerElement.insertAdjacentElement('afterend', element);
    } else {
        // 如果找不到页脚元素，尝试在页脚区域最后添加
        const footer = document.querySelector('.footer .container');
        if (footer) {
            footer.querySelector('div').appendChild(element);
        }
    }
}

async function syncStealthStatusFromSession() {
    if (isStealthModeEnabled()) return true;
    if (typeof window === 'undefined' || typeof window.checkSession !== 'function') {
        return false;
    }
    const status = await window.checkSession();
    if (status && status.error) {
        return null;
    }
    if (status && status.stealth === true) {
        window.__ENV__ = window.__ENV__ || {};
        window.__ENV__.STEALTH_MODE = true;
        return true;
    }
    return false;
}

// 页面加载完成后，等待鉴权完成再请求版本信息（避免未登录或隐身模式下外发 GitHub 请求）
function initVersionCheck() {
    if (isStealthModeEnabled()) return;
    if (typeof window !== 'undefined' && typeof window.whenAuthReady === 'function') {
        window.whenAuthReady(state => {
            if (isStealthModeEnabled()) return;
            const authError = Boolean(window.getAuthState?.()?.error);
            if (!state?.waited && !authError) {
                if (!shouldSkipRemoteVersionCheck()) addVersionInfoToFooter();
                return;
            }
            void (async () => {
                const stealthState = await syncStealthStatusFromSession();
                if (stealthState !== false || isStealthModeEnabled()) return;
                addVersionInfoToFooter();
            })();
        });
        return;
    }
    const start = async () => {
        if (typeof window !== 'undefined' && typeof window.waitForPasswordReady === 'function') {
            await window.waitForPasswordReady();
        }
        if (isStealthModeEnabled()) return;
        if (shouldSkipRemoteVersionCheck()) {
            const onVerified = () => {
                document.removeEventListener('passwordVerified', onVerified);
                document.removeEventListener('authReady', onAuthReady);
                void (async () => {
                    const stealthState = await syncStealthStatusFromSession();
                    if (stealthState !== false || isStealthModeEnabled()) return;
                    addVersionInfoToFooter();
                })();
            };
            const onAuthReady = event => {
                if (event?.detail?.allowed) {
                    onVerified();
                }
            };
            document.addEventListener('passwordVerified', onVerified);
            document.addEventListener('authReady', onAuthReady);
            return;
        }
        addVersionInfoToFooter();
    };
    void start();
}

document.addEventListener('DOMContentLoaded', initVersionCheck);
