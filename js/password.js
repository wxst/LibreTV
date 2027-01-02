// 密码保护功能（基于服务器端 HttpOnly 会话 Cookie）

let sessionVerified = null;
let settingsPasswordUnlocked = false;
let passwordModalMode = 'site';
let pendingSettingsCallback = null;
let settingsPasswordFormMode = 'add';
let settingsPasswordSubmitting = false;
let passwordSubmitting = false;
let authExpiredHandling = false;
const SETTINGS_PASSWORD_STORAGE_KEY = 'settingsPasswordV1';
const SETTINGS_PASSWORD_SALT_RE = /^[a-f0-9]{16,64}$/i;
const SETTINGS_PASSWORD_HASH_RE = /^[a-f0-9]{64}$/i;
let authStatusCheckFailed = false;
let lastAuthState = { ready: false, configured: false, authenticated: false, error: false, allowed: false };
let resolvePasswordReady = null;
let passwordReadyResolved = false;
let activeInitPromise = null;
const passwordReadyPromise = new Promise(resolve => {
    resolvePasswordReady = () => {
        if (!passwordReadyResolved) {
            passwordReadyResolved = true;
            resolve();
        }
    };
});

function waitForPasswordReady() {
    return passwordReadyPromise;
}

function getAuthState() {
    return { ...lastAuthState };
}

function isAuthReadyForApp() {
    if (isPasswordRequired()) return false;
    if (isPasswordProtected() && !isPasswordVerified()) return false;
    return true;
}

function isAuthReady() {
    return isAuthReadyForApp();
}

function isUiAuthBlocked() {
    return !isAuthReadyForApp();
}

function resolvePasswordAppPath(relPath) {
    if (typeof window !== 'undefined' && typeof window.SourceUtils?.resolveAppPath === 'function') {
        return window.SourceUtils.resolveAppPath(relPath);
    }
    const rel = String(relPath ?? '').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    return rel ? `/${rel}` : '/';
}

function whenAuthReady(callback) {
    if (typeof callback !== 'function') return;
    let called = false;
    let waited = false;
    const invoke = () => {
        if (called) return;
        called = true;
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('passwordVerified', onVerified);
            document.removeEventListener('authReady', onAuthReady);
        }
        callback({ waited });
    };
    const onVerified = () => invoke();
    const onAuthReady = event => {
        if (event?.detail?.allowed) invoke();
    };
    const check = async () => {
        await waitForPasswordReady();
        if (isAuthReadyForApp()) {
            invoke();
            return;
        }
        waited = true;
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('passwordVerified', onVerified);
            document.addEventListener('authReady', onAuthReady);
        }
    };
    void check();
}

function emitAuthReady() {
    const allowed = isAuthReadyForApp();
    lastAuthState = {
        ready: true,
        configured: isPasswordProtected(),
        authenticated: isPasswordVerified(),
        error: authStatusCheckFailed,
        allowed
    };
    if (typeof CustomEvent === 'function' && typeof document !== 'undefined' && typeof document.dispatchEvent === 'function') {
        document.dispatchEvent(new CustomEvent('authReady', { detail: { ...lastAuthState } }));
    }
}

async function checkSession() {
    try {
        const response = await fetch(resolvePasswordAppPath('api/auth/status'), {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store'
        });
        if (!response.ok) {
            return { error: true, status: response.status };
        }
        const data = await response.json();
        if (data && data.stealth === true && typeof window !== 'undefined') {
            window.__ENV__ = window.__ENV__ || {};
            window.__ENV__.STEALTH_MODE = true;
        }
        return data;
    } catch {
        return { error: true };
    }
}

function handleAuthExpired() {
    if (authExpiredHandling) return;
    authExpiredHandling = true;
    try {
        clearSessionVerified();
        settingsPasswordUnlocked = false;
        clearSensitiveViews({ keepPasswordModal: true });
        showPasswordModal();
    } finally {
        setTimeout(() => {
            authExpiredHandling = false;
        }, 1000);
    }
}

function isLegacyPasswordHash(value) {
    return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value) && !/^0+$/.test(value);
}

function getPasswordStorageKey() {
    return (typeof PASSWORD_CONFIG !== 'undefined' && PASSWORD_CONFIG.localStorageKey)
        || window.PASSWORD_CONFIG?.localStorageKey
        || 'passwordVerified';
}

function getPasswordVerificationTTL() {
    return (typeof PASSWORD_CONFIG !== 'undefined' && PASSWORD_CONFIG.verificationTTL)
        || window.PASSWORD_CONFIG?.verificationTTL
        || (7 * 24 * 60 * 60 * 1000);
}

function clearLegacyPasswordStorage() {
    try {
        localStorage.removeItem('userPassword');
        localStorage.removeItem('passwordHash');
        localStorage.removeItem('proxyAuthHash');
    } catch {
        // 忽略存储不可用场景
    }
}

function markSessionVerified() {
    sessionVerified = true;
    clearLegacyPasswordStorage();
    try {
        localStorage.setItem(getPasswordStorageKey(), JSON.stringify({
            verified: true,
            timestamp: Date.now()
        }));
    } catch {
        // 忽略存储不可用场景
    }
}

function timingSafeEqualHex(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const left = a.toLowerCase();
    const right = b.toLowerCase();
    const len = Math.max(left.length, right.length);
    if (len === 0) return false;
    let diff = left.length ^ right.length;
    for (let i = 0; i < len; i++) {
        diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
    }
    return diff === 0;
}

function generateSettingsSalt() {
    const bytes = new Uint8Array(16);
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
        window.crypto.getRandomValues(bytes);
    } else {
        for (let i = 0; i < bytes.length; i++) {
            bytes[i] = Math.floor(Math.random() * 256);
        }
    }
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function readSettingsPasswordRecord() {
    try {
        const raw = localStorage.getItem(SETTINGS_PASSWORD_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (
            !parsed ||
            parsed.v !== 1 ||
            typeof parsed.salt !== 'string' ||
            typeof parsed.hash !== 'string' ||
            !SETTINGS_PASSWORD_SALT_RE.test(parsed.salt) ||
            !SETTINGS_PASSWORD_HASH_RE.test(parsed.hash)
        ) {
            return null;
        }
        return { v: 1, salt: parsed.salt.toLowerCase(), hash: parsed.hash.toLowerCase() };
    } catch {
        return null;
    }
}

function hasSettingsPassword() {
    return Boolean(readSettingsPasswordRecord());
}

function isSettingsPasswordVerified() {
    return !hasSettingsPassword() || settingsPasswordUnlocked === true;
}

function getPasswordModalMode() {
    return passwordModalMode;
}

async function verifySettingsPassword(password) {
    const record = readSettingsPasswordRecord();
    if (!record) return true;
    try {
        const digest = await sha256(`${record.salt}:${String(password ?? '')}`);
        if (timingSafeEqualHex(digest, record.hash)) {
            settingsPasswordUnlocked = true;
            return true;
        }
        return false;
    } catch (error) {
        console.error('验证设置密码时出错:', error);
        return false;
    }
}

async function setSettingsPassword(newPassword, currentPassword = '') {
    if (typeof newPassword !== 'string' || newPassword.length === 0 || newPassword.length > 128) {
        return { ok: false, error: '请输入新密码（1-128 位）' };
    }
    if (hasSettingsPassword()) {
        const valid = await verifySettingsPassword(currentPassword);
        if (!valid) {
            return { ok: false, error: '当前设置密码错误' };
        }
    }
    let salt;
    let hash;
    try {
        salt = generateSettingsSalt();
        hash = (await sha256(`${salt}:${newPassword}`)).toLowerCase();
    } catch (error) {
        console.error('计算设置密码哈希失败:', error);
        return { ok: false, error: '加密组件加载失败，无法保存设置密码（请检查网络或使用 HTTPS 访问）' };
    }
    try {
        localStorage.setItem(SETTINGS_PASSWORD_STORAGE_KEY, JSON.stringify({ v: 1, salt, hash }));
    } catch {
        return { ok: false, error: '本地存储不可用，无法保存设置密码' };
    }
    settingsPasswordUnlocked = true;
    renderSettingsPasswordCard();
    return { ok: true };
}

async function removeSettingsPassword(currentPassword) {
    if (!hasSettingsPassword()) {
        return { ok: true };
    }
    const valid = await verifySettingsPassword(currentPassword);
    if (!valid) {
        return { ok: false, error: '当前设置密码错误' };
    }
    try {
        localStorage.removeItem(SETTINGS_PASSWORD_STORAGE_KEY);
    } catch {
        return { ok: false, error: '本地存储不可用，无法关闭设置密码' };
    }
    settingsPasswordUnlocked = false;
    renderSettingsPasswordCard();
    return { ok: true };
}

function forceHidePanel(panel) {
    if (!panel) return;
    panel.classList?.remove('show');
    panel.setAttribute?.('aria-hidden', 'true');
    panel.inert = true;
    panel.setAttribute?.('inert', '');
}

function lockSettingsPassword() {
    settingsPasswordUnlocked = false;
    if (typeof window.closeSettingsPanel === 'function') {
        window.closeSettingsPanel();
    } else {
        forceHidePanel(document.getElementById('settingsPanel'));
        closeSettingsPasswordForm();
    }
    renderSettingsPasswordCard();
}

function syncSettingsPasswordFromStorage(event) {
    if (event && event.key !== null && event.key !== SETTINGS_PASSWORD_STORAGE_KEY) {
        return;
    }
    const configured = hasSettingsPassword();
    settingsPasswordUnlocked = false;
    closeSettingsPasswordForm();
    if (configured) {
        const panel = document.getElementById('settingsPanel');
        if (panel?.classList?.contains?.('show')) {
            if (typeof window.closeSettingsPanel === 'function') {
                window.closeSettingsPanel();
            } else {
                forceHidePanel(panel);
            }
        }
    } else if (passwordModalMode === 'settings') {
        hidePasswordModal();
    }
    renderSettingsPasswordCard();
}

function renderSettingsPasswordCard() {
    const statusEl = document.getElementById('settingsPasswordStatus');
    const addBtn = document.getElementById('settingsPasswordAddBtn');
    const changeBtn = document.getElementById('settingsPasswordChangeBtn');
    const removeBtn = document.getElementById('settingsPasswordRemoveBtn');
    const lockBtn = document.getElementById('settingsPasswordLockBtn');
    if (!statusEl && !addBtn && !changeBtn && !removeBtn && !lockBtn) return;

    const configured = hasSettingsPassword();
    if (statusEl) {
        statusEl.textContent = configured
            ? '已开启设置密码（仅本设备生效）'
            : '当前未设置密码（仅本设备生效）';
    }
    if (addBtn) addBtn.classList.toggle('hidden', configured);
    if (changeBtn) changeBtn.classList.toggle('hidden', !configured);
    if (removeBtn) removeBtn.classList.toggle('hidden', !configured);
    if (lockBtn) lockBtn.classList.toggle('hidden', !configured);
}

function openSettingsPasswordForm(mode) {
    if (!['add', 'change', 'remove'].includes(mode)) return;
    settingsPasswordFormMode = mode;
    const form = document.getElementById('settingsPasswordForm');
    const currentInput = document.getElementById('settingsPasswordCurrent');
    const newInput = document.getElementById('settingsPasswordNew');
    const confirmInput = document.getElementById('settingsPasswordConfirm');
    const errorEl = document.getElementById('settingsPasswordFormError');
    const saveBtn = document.getElementById('settingsPasswordSaveBtn');
    if (!form) return;

    const needCurrent = mode === 'change' || mode === 'remove';
    const needNew = mode === 'add' || mode === 'change';
    if (currentInput) {
        currentInput.value = '';
        currentInput.classList.toggle('hidden', !needCurrent);
    }
    if (newInput) {
        newInput.value = '';
        newInput.classList.toggle('hidden', !needNew);
    }
    if (confirmInput) {
        confirmInput.value = '';
        confirmInput.classList.toggle('hidden', !needNew);
    }
    if (errorEl) {
        errorEl.textContent = '';
        errorEl.classList.add('hidden');
    }
    if (saveBtn) {
        saveBtn.textContent = mode === 'add' ? '保存设置密码' : mode === 'change' ? '确认修改' : '确认关闭密码';
    }
    form.classList.remove('hidden');
    const focusTarget = needCurrent ? currentInput : newInput;
    if (focusTarget && typeof focusTarget.focus === 'function') {
        focusTarget.focus();
    }
}

function closeSettingsPasswordForm() {
    const form = document.getElementById('settingsPasswordForm');
    if (!form) return;
    form.classList.add('hidden');
    for (const id of ['settingsPasswordCurrent', 'settingsPasswordNew', 'settingsPasswordConfirm']) {
        const input = document.getElementById(id);
        if (input) input.value = '';
    }
    const errorEl = document.getElementById('settingsPasswordFormError');
    if (errorEl) {
        errorEl.textContent = '';
        errorEl.classList.add('hidden');
    }
}

async function submitSettingsPasswordForm(event) {
    event?.preventDefault?.();
    if (settingsPasswordSubmitting) return;
    const currentVal = document.getElementById('settingsPasswordCurrent')?.value || '';
    const newVal = document.getElementById('settingsPasswordNew')?.value || '';
    const confirmVal = document.getElementById('settingsPasswordConfirm')?.value || '';
    const errorEl = document.getElementById('settingsPasswordFormError');
    const showFormError = msg => {
        if (!errorEl) return;
        errorEl.textContent = msg;
        errorEl.classList.remove('hidden');
    };

    if ((settingsPasswordFormMode === 'add' || settingsPasswordFormMode === 'change') && newVal !== confirmVal) {
        showFormError('两次输入的新密码不一致');
        return;
    }

    const saveBtn = document.getElementById('settingsPasswordSaveBtn');
    const prevBtnText = saveBtn?.textContent || '';
    settingsPasswordSubmitting = true;
    if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.setAttribute?.('aria-busy', 'true');
        saveBtn.textContent = '处理中...';
    }
    let result;
    try {
        if (settingsPasswordFormMode === 'remove') {
            result = await removeSettingsPassword(currentVal);
        } else {
            result = await setSettingsPassword(newVal, currentVal);
        }
    } finally {
        settingsPasswordSubmitting = false;
        if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.removeAttribute?.('aria-busy');
            saveBtn.textContent = prevBtnText;
        }
    }

    if (!result.ok) {
        showFormError(result.error || '操作失败，请重试');
        return;
    }

    closeSettingsPasswordForm();
    const toastMsg = settingsPasswordFormMode === 'add'
        ? '已添加设置密码'
        : settingsPasswordFormMode === 'change'
            ? '设置密码已修改'
            : '已关闭设置密码';
    window.showToast?.(toastMsg, 'success');
}

function clearSessionVerified() {
    sessionVerified = false;
    clearLegacyPasswordStorage();
    try {
        localStorage.removeItem(getPasswordStorageKey());
    } catch {
        // 忽略存储不可用场景
    }
}

/**
 * 检查是否设置了密码保护
 */
function isPasswordProtected() {
    const env = window.__ENV__;
    if (!env) return false;
    if (env.PASSWORD_PROTECTED === true) return true;
    return isLegacyPasswordHash(env.PASSWORD);
}

/**
 * 检查是否强制要求设置密码
 */
function isPasswordRequired() {
    return !isPasswordProtected();
}

/**
 * 强制密码保护检查 - 防止绕过
 */
function ensurePasswordProtection() {
    if (isPasswordRequired()) {
        showPasswordModal();
        throw new Error('Password protection is required');
    }
    if (isPasswordProtected() && !isPasswordVerified()) {
        showPasswordModal();
        throw new Error('Password verification required');
    }
    return true;
}

/**
 * 统一鉴权守卫：封装 ensurePasswordProtection 的 try/catch 与告警/提示样板
 */
function requireAuth(options = {}) {
    try {
        const check = typeof window.ensurePasswordProtection === 'function'
            ? window.ensurePasswordProtection
            : ensurePasswordProtection;
        check();
        return true;
    } catch (error) {
        if (!options?.silent) {
            console.warn('Password protection check failed:', error?.message || error);
        }
        if (options?.message && typeof window.showToast === 'function') {
            window.showToast(options.message, 'warning');
        }
        return false;
    }
}

/**
 * 通过后端会话接口验证密码（不保存密码或哈希）
 */
async function verifyPassword(password, { emitEvent = true } = {}) {
    try {
        const response = await fetch(resolvePasswordAppPath('api/auth/login'), {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ password })
        });
        if (response.ok) {
            if (typeof response.json === 'function') {
                try {
                    const data = await response.json();
                    if (data && data.stealth === true && typeof window !== 'undefined') {
                        window.__ENV__ = window.__ENV__ || {};
                        window.__ENV__.STEALTH_MODE = true;
                    }
                } catch {
                    // 忽略非 JSON 或空体登录响应
                }
            }
            authStatusCheckFailed = false;
            markSessionVerified();
            if (emitEvent) emitAuthReady();
            return true;
        }
        clearSessionVerified();
        return false;
    } catch (error) {
        console.error('验证密码时出错:', error);
        return false;
    }
}

/**
 * 检查当前会话是否已验证
 */
function isPasswordVerified() {
    try {
        if (!isPasswordProtected()) return false;
        if (sessionVerified === true) return true;
        if (sessionVerified === false) return false;

        const stored = localStorage.getItem(getPasswordStorageKey());
        if (!stored) return false;

        const parsed = JSON.parse(stored);
        if (!parsed || parsed.verified !== true || typeof parsed.timestamp !== 'number') {
            return false;
        }
        if (parsed.passwordHash) {
            return false;
        }
        return Date.now() - parsed.timestamp < getPasswordVerificationTTL();
    } catch (error) {
        console.error('检查密码验证状态时出错:', error);
        return false;
    }
}

function clearSensitiveViews(options) {
    const { keepPasswordModal = false } = options || {};
    const hideDrawer = typeof forceHidePanel === 'function'
        ? forceHidePanel
        : panel => {
            if (!panel) return;
            panel.classList?.remove('show');
            panel.setAttribute?.('aria-hidden', 'true');
            panel.inert = true;
            panel.setAttribute?.('inert', '');
        };
    window.cancelActiveSearch?.();
    if (typeof window.resetSearchState === 'function') {
        window.resetSearchState();
    } else {
        const searchInput = document.getElementById('searchInput');
        if (searchInput) searchInput.value = '';
    }
    window.cancelPlayFromHistory?.();
    window.cancelMovieSourceSpeedChecks?.();
    window.cancelResourceSwitchSpeedChecks?.();
    window.cancelDoubanRequests?.();
    window.SourceHealth?.cancel?.();
    window.SourceAutopilot?.cancel?.();
    window.SourceBenchmark?.cancel?.();
    window.SourceAvailability?.clearQueue?.();
    if (typeof window.closeSettingsPanel === 'function') {
        window.closeSettingsPanel();
    } else {
        hideDrawer(document.getElementById('settingsPanel'));
    }
    if (typeof window.closeHistoryPanel === 'function') {
        window.closeHistoryPanel();
    } else {
        hideDrawer(document.getElementById('historyPanel'));
    }
    closeSettingsPasswordForm();

    const modal = document.getElementById('modal');
    const modalContent = document.getElementById('modalContent');
    if (modal && modalContent && typeof window.closeModal === 'function') {
        window.closeModal();
    }
    if (modal) {
        modal.classList?.add('hidden');
    }
    if (modalContent) {
        modalContent.innerHTML = '';
    }

    const castPanels = typeof document.querySelectorAll === 'function'
        ? document.querySelectorAll('.cast-panel-backdrop')
        : [];
    for (const castPanel of castPanels || []) {
        if (castPanel) castPanel.hidden = true;
    }

    const errorEl = document.getElementById('error');
    if (errorEl?.style) errorEl.style.display = 'none';
    const playerLoadings = typeof document.querySelectorAll === 'function'
        ? Array.from(document.querySelectorAll('#player-loading'))
        : [];
    if (!playerLoadings.length) {
        const singleLoading = document.getElementById('player-loading');
        if (singleLoading) playerLoadings.push(singleLoading);
    }
    for (const loadingEl of playerLoadings) {
        if (loadingEl?.style) loadingEl.style.display = 'none';
    }
    const updateBanner = document.getElementById('androidAppUpdateBanner');
    if (updateBanner) updateBanner.hidden = true;

    const results = document.getElementById('results');
    if (results) results.innerHTML = '';
    document.getElementById('resultsArea')?.classList?.add('hidden');

    const filterBar = document.getElementById('searchFilterBar');
    if (filterBar) {
        filterBar.hidden = true;
        filterBar.innerHTML = '';
    }

    const historyList = document.getElementById('historyList');
    if (historyList) historyList.innerHTML = '';
    const continueWatching = document.getElementById('continueWatching');
    if (continueWatching) continueWatching.classList?.add('hidden');
    const continueList = document.getElementById('continueWatchingList');
    if (continueList) continueList.innerHTML = '';
    const watchLater = document.getElementById('watchLater');
    if (watchLater) watchLater.classList?.add('hidden');
    const watchLaterList = document.getElementById('watchLaterList');
    if (watchLaterList) watchLaterList.innerHTML = '';
    const recentSearches = document.getElementById('recentSearches');
    if (recentSearches) recentSearches.innerHTML = '';

    const doubanArea = document.getElementById('doubanArea');
    if (doubanArea) doubanArea.classList?.add('hidden');
    const doubanResults = document.getElementById('douban-results');
    if (doubanResults) doubanResults.innerHTML = '';

    if (!keepPasswordModal) {
        const passwordModal = document.getElementById('passwordModal');
        if (passwordModal) {
            if (passwordModal.style) passwordModal.style.display = 'none';
            passwordModal.classList?.add('hidden');
        }
    }
}

/**
 * 退出登录并清除会话 Cookie
 */
async function logoutPassword(options = {}) {
    const showModal = options?.showModal !== false;
    try {
        await fetch(resolvePasswordAppPath('api/auth/logout'), {
            method: 'POST',
            credentials: 'same-origin'
        });
    } catch (error) {
        console.error('退出登录时出错:', error);
    } finally {
        clearSessionVerified();
        settingsPasswordUnlocked = false;
        clearSensitiveViews({ keepPasswordModal: showModal });
        lastAuthState = { ...lastAuthState, authenticated: false, allowed: false };
        if (showModal) {
            showPasswordModal();
        }
    }
}

// 全局导出
window.isPasswordProtected = isPasswordProtected;
window.isPasswordRequired = isPasswordRequired;
window.isPasswordVerified = isPasswordVerified;
window.hasSettingsPassword = hasSettingsPassword;
window.isSettingsPasswordVerified = isSettingsPasswordVerified;
window.verifySettingsPassword = verifySettingsPassword;
window.setSettingsPassword = setSettingsPassword;
window.removeSettingsPassword = removeSettingsPassword;
window.lockSettingsPassword = lockSettingsPassword;
window.getPasswordModalMode = getPasswordModalMode;
window.renderSettingsPasswordCard = renderSettingsPasswordCard;
window.openSettingsPasswordForm = openSettingsPasswordForm;
window.closeSettingsPasswordForm = closeSettingsPasswordForm;
window.submitSettingsPasswordForm = submitSettingsPasswordForm;
window.verifyPassword = verifyPassword;
window.logoutPassword = logoutPassword;
window.hasActiveSearchQuery = hasActiveSearchForDoubanSuppress;
window.ensurePasswordProtection = ensurePasswordProtection;
window.requireAuth = requireAuth;
window.checkSession = checkSession;
window.waitForPasswordReady = waitForPasswordReady;
window.getAuthState = getAuthState;
window.isAuthReadyForApp = isAuthReadyForApp;
window.isAuthReady = isAuthReady;
window.isUiAuthBlocked = isUiAuthBlocked;
window.clearSensitiveViews = clearSensitiveViews;
window.handleAuthExpired = handleAuthExpired;

// SHA-256 实现（保留供配置导出等非鉴权功能使用；HTTP 环境下按需懒加载 libs/sha256.min.js）
let jsSha256LoadPromise = null;

function loadJsSha256Fallback() {
    if (typeof window._jsSha256 === 'function') {
        return Promise.resolve(window._jsSha256);
    }
    if (jsSha256LoadPromise) {
        return jsSha256LoadPromise;
    }
    jsSha256LoadPromise = new Promise((resolve, reject) => {
        if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
            jsSha256LoadPromise = null;
            reject(new Error('No SHA-256 implementation available.'));
            return;
        }
        const target = document.head || document.documentElement || document.body;
        if (!target || typeof target.appendChild !== 'function') {
            jsSha256LoadPromise = null;
            reject(new Error('No SHA-256 implementation available.'));
            return;
        }
        const prevSha256 = window.sha256;
        const script = document.createElement('script');
        script.src = resolvePasswordAppPath('libs/sha256.min.js');
        script.async = true;
        const cleanup = () => {
            script.onload = null;
            script.onerror = null;
        };
        script.onload = () => {
            cleanup();
            if (typeof window.sha256 === 'function' && window.sha256 !== prevSha256) {
                window._jsSha256 = window.sha256;
                window.sha256 = prevSha256 || sha256;
            }
            if (typeof window._jsSha256 === 'function') {
                resolve(window._jsSha256);
            } else {
                jsSha256LoadPromise = null;
                reject(new Error('No SHA-256 implementation available.'));
            }
        };
        script.onerror = () => {
            cleanup();
            script.remove?.();
            jsSha256LoadPromise = null;
            reject(new Error('Failed to load SHA-256 fallback script.'));
        };
        target.appendChild(script);
    });
    return jsSha256LoadPromise;
}

async function sha256(message) {
    if (window.crypto && crypto.subtle && crypto.subtle.digest) {
        const msgBuffer = new TextEncoder().encode(message);
        const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    }
    if (typeof window._jsSha256 === 'function') {
        return window._jsSha256(message);
    }
    const fallback = await loadJsSha256Fallback();
    return fallback(message);
}

/**
 * 显示密码验证弹窗
 */
function showPasswordModal() {
    passwordModalMode = 'site';
    pendingSettingsCallback = null;
    const passwordModal = document.getElementById('passwordModal');
    if (passwordModal) {
        // 防止出现豆瓣区域滚动条
        const doubanArea = document.getElementById('doubanArea');
        const passwordCancelBtn = document.getElementById('passwordCancelBtn');
        if (doubanArea) doubanArea.classList.add('hidden');
        if (passwordCancelBtn) passwordCancelBtn.classList.add('hidden');

        const title = passwordModal.querySelector('h2');
        const description = passwordModal.querySelector('p');
        const form = passwordModal.querySelector('form');
        const errorMsg = document.getElementById('passwordError');
        const existingRetryBtn = document.getElementById('passwordRetryBtn');
        if (existingRetryBtn) existingRetryBtn.remove?.();

        if (isPasswordRequired() && authStatusCheckFailed) {
            if (title) title.textContent = '连接验证服务失败';
            if (description) description.textContent = '暂时无法连接到验证服务，请检查网络后重试';
            if (form) form.style.display = 'none';
            if (errorMsg) {
                errorMsg.textContent = '无法获取验证状态，请重试或刷新页面';
                errorMsg.classList.remove('hidden');
                errorMsg.className = 'text-amber-400 mt-2 font-medium';
                if (typeof document.createElement === 'function' && errorMsg.parentNode?.appendChild) {
                    const retryBtn = document.createElement('button');
                    retryBtn.id = 'passwordRetryBtn';
                    retryBtn.type = 'button';
                    retryBtn.className = 'lt-btn lt-btn-primary mt-4 w-full';
                    retryBtn.textContent = '重试连接';
                    retryBtn.addEventListener('click', () => {
                        retryBtn.disabled = true;
                        retryBtn.textContent = '正在重试...';
                        initPasswordProtection();
                    });
                    errorMsg.parentNode.appendChild(retryBtn);
                }
            }
        } else if (isPasswordRequired()) {
            if (title) title.textContent = '需要设置密码';
            if (description) description.textContent = '请先在部署平台设置 PASSWORD 或 PASSWORD_HASH 环境变量来保护您的实例';
            if (form) form.style.display = 'none';
            if (errorMsg) {
                errorMsg.textContent = '为确保安全，必须设置 PASSWORD 或 PASSWORD_HASH 环境变量才能使用本服务，请联系管理员进行配置';
                errorMsg.classList.remove('hidden');
                errorMsg.className = 'text-red-500 mt-2 font-medium';
            }
        } else {
            if (title) title.textContent = '访问验证';
            if (description) description.textContent = '请输入密码继续访问';
            if (form) form.style.display = 'block';
            if (errorMsg) {
                errorMsg.textContent = '密码错误，请重试';
                errorMsg.className = 'text-red-500 mt-2 hidden';
            }
        }

        passwordModal.classList?.remove('hidden');
        passwordModal.style.display = 'flex';

        if (!isPasswordRequired()) {
            setTimeout(() => {
                const passwordInput = document.getElementById('passwordInput');
                if (passwordInput) {
                    passwordInput.focus();
                }
            }, 100);
        }
    }
}

function showSettingsPasswordModal(onSuccess) {
    passwordModalMode = 'settings';
    pendingSettingsCallback = typeof onSuccess === 'function' ? onSuccess : null;
    const passwordModal = document.getElementById('passwordModal');
    if (!passwordModal) return;

    const passwordCancelBtn = document.getElementById('passwordCancelBtn');
    if (passwordCancelBtn) passwordCancelBtn.classList.remove('hidden');

    const title = passwordModal.querySelector('h2');
    const description = passwordModal.querySelector('p');
    const form = passwordModal.querySelector('form');
    const errorMsg = document.getElementById('passwordError');
    const existingRetryBtn = document.getElementById('passwordRetryBtn');
    if (existingRetryBtn) existingRetryBtn.remove?.();

    if (title) title.textContent = '设置访问验证';
    if (description) description.textContent = '请输入本设备的设置密码以打开设置面板';
    if (form) form.style.display = 'block';
    if (errorMsg) {
        errorMsg.textContent = '设置密码错误，请重试';
        errorMsg.className = 'text-red-500 mt-2 hidden';
    }

    const passwordInput = document.getElementById('passwordInput');
    if (passwordInput) passwordInput.value = '';
    passwordModal.classList?.remove('hidden');
    passwordModal.style.display = 'flex';
    setTimeout(() => {
        if (passwordInput) passwordInput.focus();
    }, 100);
}

function hasActiveSearchForDoubanSuppress() {
    const resultsArea = document.getElementById('resultsArea');
    if (resultsArea && !resultsArea.classList?.contains('hidden')) {
        return true;
    }
    try {
        const loc = window.location;
        const pathname = String(loc?.pathname || '');
        const basePath = typeof window !== 'undefined' && typeof window.SourceUtils?.getAppBasePath === 'function'
            ? window.SourceUtils.getAppBasePath(loc)
            : '/';
        const relPath = basePath !== '/' && pathname.startsWith(basePath)
            ? `/${pathname.slice(basePath.length)}`
            : pathname;
        if (relPath.startsWith('/s=') && decodeURIComponent(relPath.slice(3)).trim()) {
            return true;
        }
        const searchStr = String(loc?.search || '');
        if (searchStr) {
            const params = new URLSearchParams(searchStr);
            if (String(params.get('s') || '').trim()) {
                return true;
            }
        }
    } catch {
        // 忽略非法 URL 参数
    }
    const searchInput = document.getElementById('searchInput');
    if (searchInput && String(searchInput.value || '').trim()) {
        return true;
    }
    return false;
}

/**
 * 隐藏密码验证弹窗
 */
function hidePasswordModal() {
    const passwordModal = document.getElementById('passwordModal');
    if (passwordModal) {
        hidePasswordError();

        const passwordInput = document.getElementById('passwordInput');
        if (passwordInput) passwordInput.value = '';

        passwordModal.style.display = 'none';
        passwordModal.classList?.add('hidden');

        if (passwordModalMode === 'settings') {
            passwordModalMode = 'site';
            pendingSettingsCallback = null;
            return;
        }

        if (isPasswordRequired() || (isPasswordProtected() && !isPasswordVerified())) {
            return;
        }

        // 如果启用豆瓣区域且当前无活跃搜索词或结果页，则显示豆瓣区域
        const doubanArea = document.getElementById('doubanArea');
        if (localStorage.getItem('doubanEnabled') === 'true' && doubanArea) {
            if (!hasActiveSearchForDoubanSuppress()) {
                doubanArea.classList.remove('hidden');
                if (typeof initDouban === 'function') initDouban();
            }
        }
    }
}

/**
 * 显示密码错误信息
 */
function showPasswordError() {
    const errorElement = document.getElementById('passwordError');
    if (errorElement) {
        errorElement.classList.remove('hidden');
    }
}

/**
 * 隐藏密码错误信息
 */
function hidePasswordError() {
    const errorElement = document.getElementById('passwordError');
    if (errorElement) {
        errorElement.classList.add('hidden');
    }
}

/**
 * 处理密码提交事件（异步）
 */
async function handlePasswordSubmit() {
    if (passwordSubmitting) return;
    passwordSubmitting = true;
    try {
        const passwordInput = document.getElementById('passwordInput');
        const password = passwordInput ? passwordInput.value : '';
        if (passwordModalMode === 'settings') {
            const valid = await verifySettingsPassword(password);
            if (valid) {
                const callback = pendingSettingsCallback;
                hidePasswordModal();
                callback?.();
            } else {
                showPasswordError();
                if (passwordInput) {
                    passwordInput.value = '';
                    passwordInput.focus();
                }
            }
            return;
        }
        if (await verifyPassword(password, { emitEvent: false })) {
            hidePasswordModal();
            emitAuthReady();
            document.dispatchEvent(new CustomEvent('passwordVerified'));
        } else {
            showPasswordError();
            if (passwordInput) {
                passwordInput.value = '';
                passwordInput.focus();
            }
        }
    } finally {
        passwordSubmitting = false;
    }
}

/**
 * 初始化密码验证系统：先向后端查询会话状态并同步前端状态
 */
function initPasswordProtection() {
    if (activeInitPromise) {
        return activeInitPromise;
    }

    activeInitPromise = (async () => {
        const wasVerified = isPasswordVerified();
        try {
            const status = await checkSession();

            if (status && !status.error) {
                authStatusCheckFailed = false;
                window.__ENV__ = window.__ENV__ || {};
                window.__ENV__.PASSWORD_PROTECTED = Boolean(status.configured);
                if (status.stealth === true) {
                    window.__ENV__.STEALTH_MODE = true;
                }

                if (!status.configured) {
                    clearSessionVerified();
                    clearSensitiveViews({ keepPasswordModal: true });
                    showPasswordModal();
                    return;
                }
                if (status.authenticated) {
                    markSessionVerified();
                    hidePasswordModal();
                    if (!wasVerified) {
                        document.dispatchEvent(new CustomEvent('passwordVerified'));
                    }
                    return;
                }
                clearSessionVerified();
                clearSensitiveViews({ keepPasswordModal: true });
                showPasswordModal();
                return;
            }
            authStatusCheckFailed = true;
        } catch (error) {
            authStatusCheckFailed = true;
            console.warn('检查会话状态失败，使用本地状态回退:', error);
        } finally {
            emitAuthReady();
            resolvePasswordReady();
            activeInitPromise = null;
        }

        if (isPasswordRequired() || !isPasswordVerified()) {
            clearSensitiveViews({ keepPasswordModal: true });
            showPasswordModal();
        }
    })();

    return activeInitPromise;
}

window.showPasswordModal = showPasswordModal;
window.showSettingsPasswordModal = showSettingsPasswordModal;
window.hidePasswordModal = hidePasswordModal;
window.handlePasswordSubmit = handlePasswordSubmit;
window.initPasswordProtection = initPasswordProtection;
window.whenAuthReady = whenAuthReady;

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', syncSettingsPasswordFromStorage);
}

document.addEventListener('DOMContentLoaded', function () {
    renderSettingsPasswordCard();
    initPasswordProtection();
});
