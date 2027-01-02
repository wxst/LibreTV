// 首页设置里的安卓 App 卡片与自动更新：
// - 新版安卓壳（>= 1.2.5）：鉴权就绪后每会话自动检查一次，支持应用内下载、校验与覆盖安装。
// - 旧版安卓壳（1.2.3 / 1.2.4）：同源检查 download/android-update.json，按壳版本与隐私模式引导升级到支持自动更新的新壳。
// - 普通安卓/电视/电脑浏览器：显示 App 下载入口（iOS 不显示）。
(() => {
    const app = window.LibreTVApp;
    const AUTO_CHECK_KEY = 'libretvAppUpdateAutoCheckedV1';
    const DISMISSED_KEY = 'libretvAppUpdateDismissedV1';
    const DEFAULT_MANIFEST_URL = '/download/android-update.json';
    const CHANGE_SITE_MESSAGE = '更换网站地址后会回到地址输入页面，确定吗？';

    let uiRefs = null;
    let currentState = null;
    let bannerFlowActive = false;
    let lastBannerVisible = false;
    let lastNativeVersionName = '';
    let pendingCheckFocusRestore = false;

    function isAndroidBrowser(ua = navigator.userAgent) {
        return /Android/i.test(ua || '') && !/LibreTVApp\//.test(ua || '');
    }

    // phone / tv / ios / desktop
    function deviceKind(ua = navigator.userAgent, platform = navigator.platform, touchPoints = navigator.maxTouchPoints) {
        const agent = ua || '';
        if (/iPhone|iPad|iPod/i.test(agent) || (platform === 'MacIntel' && touchPoints > 1)) return 'ios';
        if (window.TVMode?.detectTv?.(agent, '', null) || /\bAndroid TV\b|\bAFT[A-Z0-9]|BRAVIA|SMART-TV|SmartTV|\bMiTV|MIBOX|HiTV/i.test(agent)) return 'tv';
        if (/Android/i.test(agent)) return 'phone';
        return 'desktop';
    }

    function normalizeSemverParts(raw) {
        const cleaned = String(raw || '').trim().replace(/^v/i, '').split('-')[0].split('+')[0];
        if (!cleaned || !/^\d+(?:\.\d+)*$/.test(cleaned)) return null;
        return cleaned.split('.').map(n => Number(n));
    }

    function compareSemver(left, right) {
        const a = normalizeSemverParts(left);
        const b = normalizeSemverParts(right);
        if (!a || !b) return 0;
        const len = Math.max(a.length, b.length);
        for (let i = 0; i < len; i++) {
            const x = a[i] || 0;
            const y = b[i] || 0;
            if (x > y) return 1;
            if (x < y) return -1;
        }
        return 0;
    }

    function parseCapabilities() {
        if (!app || typeof app.appUpdateCapabilities !== 'function') return null;
        try {
            const raw = app.appUpdateCapabilities();
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || parsed.inAppUpdate !== true) return null;
            return parsed;
        } catch {
            return null;
        }
    }

    function hasNativeUpdater() {
        return Boolean(
            app &&
            typeof app.checkAppUpdate === 'function' &&
            typeof app.startAppUpdate === 'function'
        );
    }

    function currentFlavor() {
        const caps = parseCapabilities();
        if (caps && (caps.flavor === 'tv' || caps.flavor === 'phone')) return caps.flavor;
        try {
            const ver = typeof app?.version === 'function' ? String(app.version() || '') : '';
            if (/-tv\b/i.test(ver)) return 'tv';
        } catch { /* ignore */ }
        return /\bTV\b/.test(navigator.userAgent || '') ? 'tv' : 'phone';
    }

    function safeApkPath(rawPath) {
        const value = String(rawPath || '').trim();
        if (!value || value.includes('..') || value.includes('\\') || value.includes('?') || value.includes('#')) return '';
        if (/^\/\/|^[a-z][a-z0-9+.-]*:/i.test(value)) return '';
        if (/^download\/[^/]+\.apk$/i.test(value)) return value;
        if (!/^\/(?:[^/]+\/)*download\/[^/]+\.apk$/i.test(value)) return '';
        const segments = value.split('/').slice(1);
        if (segments.some(seg => seg === '.' || seg === '..')) return '';
        return value;
    }

    function resolveSiteBasePath() {
        const rawBase = (typeof document !== 'undefined' && document.baseURI)
            || (typeof window !== 'undefined' && window.location?.href)
            || '';
        if (!rawBase) return '/';
        if (typeof window !== 'undefined' && typeof window.SourceUtils?.getAppBasePath === 'function') {
            return window.SourceUtils.getAppBasePath(rawBase);
        }
        try {
            const parsed = new URL(rawBase);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '/';
            let pathname = (parsed.pathname || '/').replace(/\/{2,}/g, '/');
            if (pathname === '/') return '/';
            const searchIdx = pathname.indexOf('/s=');
            if (searchIdx >= 0) return pathname.slice(0, searchIdx + 1) || '/';
            const pageMatch = pathname.match(/^(.*)\/(?:index|player|watch|cast|about|diagnostics|offline)\.html$/i)
                || pathname.match(/^(.*)\/watch\/?$/i)
                || pathname.match(/^(.*)\/(?:api|proxy|download|libs|image|css|js)(?:\/.*)?$/i)
                || pathname.match(/^(.*)\/[^/]+\.html?$/i);
            if (pageMatch) return `${pageMatch[1] || ''}/`;
            return pathname.endsWith('/') ? pathname : `${pathname}/`;
        } catch {
            return '/';
        }
    }

    function resolveManifestUrl() {
        const basePath = resolveSiteBasePath();
        return basePath === '/' ? DEFAULT_MANIFEST_URL : `${basePath}download/android-update.json`;
    }

    function resolveApkHref(rawPath) {
        const safePath = safeApkPath(rawPath);
        if (!safePath) return '';
        const basePath = resolveSiteBasePath();
        if (/^download\//i.test(safePath)) {
            return `${basePath}${safePath}`;
        }
        if (basePath !== '/' && /^\/download\//i.test(safePath)) {
            return `${basePath.slice(0, -1)}${safePath}`;
        }
        return safePath;
    }

    function isStealthSite() {
        if (typeof window === 'undefined') return false;
        if (window.__ENV__?.STEALTH_MODE === true) return true;
        try {
            if (typeof window.isStealthMode === 'function' && window.isStealthMode() === true) return true;
        } catch { /* ignore */ }
        return false;
    }

    function isLegacyNoDownloadShell(version) {
        if (!normalizeSemverParts(version)) return false;
        return compareSemver(version, '1.2.3') <= 0;
    }

    function resolveLegacyInfo(state) {
        let localVersion = '';
        if (state?.currentVersionName) {
            localVersion = String(state.currentVersionName);
        } else {
            try {
                localVersion = typeof app?.version === 'function' ? String(app.version() || '') : '';
            } catch {
                localVersion = '';
            }
        }
        const flavor = (state?.flavor === 'tv' || state?.flavor === 'phone') ? state.flavor : currentFlavor();
        const noDownload = typeof state?.legacyNoDownload === 'boolean'
            ? state.legacyNoDownload
            : isLegacyNoDownloadShell(localVersion);
        const stealth = typeof state?.stealthSite === 'boolean'
            ? state.stealthSite
            : isStealthSite();
        return { localVersion, flavor, noDownload, stealth, hideDirectLink: noDownload || stealth };
    }

    function readSession(key) {
        try {
            return window.sessionStorage?.getItem(key) || '';
        } catch {
            return '';
        }
    }

    function writeSession(key, value) {
        try {
            window.sessionStorage?.setItem(key, String(value));
        } catch { /* ignore */ }
    }

    function formatSize(bytes) {
        const size = Number(bytes);
        if (!Number.isFinite(size) || size <= 0) return '';
        if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
        return `${Math.max(1, Math.round(size / 1024))} KB`;
    }

    function versionKey(state) {
        if (!state) return '';
        if (state.versionCode) return String(state.versionCode);
        return String(state.versionName || '');
    }

    function buildUpdateMessage(state) {
        const ver = state.versionName ? `v${state.versionName}` : '新版本';
        const sizeText = formatSize(state.size);
        const notes = state.notes ? `：${state.notes}` : '';
        switch (state.state) {
            case 'checking':
                return '正在检查 App 更新…';
            case 'up_to_date':
                return `当前已是最新 App 版本（v${String(state.currentVersionName || app?.version?.() || '').replace(/^v/i, '')}）。`;
            case 'available': {
                const suffix = sizeText ? `（${sizeText}）` : '';
                if (state.legacy) {
                    const info = resolveLegacyInfo(state);
                    if (info.noDownload) {
                        if (info.flavor === 'tv') {
                            return `发现新版本 ${ver}${suffix}。当前旧版电视 App 不支持直接下载，请用电视浏览器或电脑下载安装包${info.stealth ? '（需先登录本站）' : ''}后通过 U 盘覆盖安装；升级后支持应用内自动更新${notes}`;
                        }
                        return `发现新版本 ${ver}${suffix}。当前旧版 App 不支持直接下载，请在系统浏览器打开本站${info.stealth ? '并登录后进入设置' : ''}下载安装包覆盖安装；升级后支持应用内自动更新${notes}`;
                    }
                    if (info.stealth) {
                        if (info.flavor === 'tv') {
                            return `发现新版本 ${ver}${suffix}。当前站点已开启隐私模式，直接跳转下载会提示 404；请在电视浏览器或电脑打开本站登录后进入设置下载覆盖安装（或 U 盘安装）；升级后支持应用内自动更新${notes}`;
                        }
                        return `发现新版本 ${ver}${suffix}。当前站点已开启隐私模式，直接跳转下载会提示 404；请在系统浏览器打开本站登录后进入设置下载覆盖安装；升级后支持应用内自动更新${notes}`;
                    }
                    return `发现新版本 ${ver}${suffix}，请下载覆盖安装；升级后支持应用内自动更新${notes}`;
                }
                return `发现新版本 ${ver}${suffix}${notes}`;
            }
            case 'downloading': {
                const pct = Math.max(0, Math.min(100, Number(state.percent) || 0));
                return `正在下载 ${ver}：${pct}%${sizeText ? `（共 ${sizeText}）` : ''}`;
            }
            case 'verifying':
                return `正在校验 ${ver} 安装包与签名…`;
            case 'permission_required':
                return `请开启「允许安装未知应用」权限，授权后将自动安装 ${ver}。`;
            case 'installing':
                return `已打开系统安装器，请按提示完成 ${ver} 覆盖安装；若已取消或未弹出，可点击「重新安装」。`;
            case 'cancelled':
                return `已取消更新 ${ver}。`;
            case 'error':
                return `更新检查或安装失败：${state.error || '请稍后重试'}`;
            default:
                return '';
        }
    }

    function setVisible(el, visible) {
        if (el) el.hidden = !visible;
    }

    function isFocusInside(container, controls, target) {
        if (!target) return false;
        if (container && (target === container || Boolean(container.contains?.(target)))) return true;
        return controls.includes(target);
    }

    function isControlActionable(el, container) {
        if (!el || el.hidden || el.disabled || typeof el.focus !== 'function') return false;
        if (container?.hidden) return false;
        if (el.closest?.('[hidden], [inert], [aria-hidden="true"]')) return false;
        if (typeof window.isElementVisible === 'function') {
            try {
                if (!window.isElementVisible(el)) return false;
            } catch { /* ignore */ }
        }
        return true;
    }

    function focusControl(el) {
        if (!el || typeof el.focus !== 'function') return false;
        try {
            el.focus({ preventScroll: true });
        } catch {
            el.focus();
        }
        return true;
    }

    function focusFirstActionable(controls, container) {
        for (const el of controls) {
            if (isControlActionable(el, container)) {
                return focusControl(el);
            }
        }
        return false;
    }

    function focusSafeCardFallback() {
        const target = (uiRefs?.updateBox && !uiRefs.updateBox.hidden)
            ? uiRefs.updateBox
            : uiRefs?.card;
        if (!target) return false;
        if (typeof target.setAttribute === 'function' && target.getAttribute?.('tabindex') === null) {
            target.setAttribute('tabindex', '-1');
        }
        return focusControl(target);
    }

    function findPageFocusTarget() {
        const candidates = [];
        const searchInput = document.getElementById?.('searchInput');
        if (searchInput) candidates.push(searchInput);
        const settingsBtn = document.querySelector?.('.lt-topbar-settings');
        if (settingsBtn) candidates.push(settingsBtn);
        const fallback = document.querySelector?.('main button:not([disabled]), main a[href], header button:not([disabled]), header a[href]');
        if (fallback) candidates.push(fallback);
        for (const el of candidates) {
            if (isControlActionable(el, null)) {
                return el;
            }
        }
        return null;
    }

    function renderState(state) {
        currentState = state || null;
        if (!uiRefs || !state) return;

        if (!state.legacy && state.versionName) {
            lastNativeVersionName = String(state.versionName);
        } else if (state.state === 'up_to_date') {
            lastNativeVersionName = '';
        }
        if (state.state === 'up_to_date' || state.state === 'cancelled') {
            bannerFlowActive = false;
        }

        const previousActive = document.activeElement || null;
        const bannerControls = [
            uiRefs.bannerCancelBtn,
            uiRefs.bannerInstallBtn,
            uiRefs.bannerDownloadLink,
            uiRefs.bannerDismissBtn
        ];
        const safeCardControls = [
            uiRefs.cancelBtn,
            uiRefs.installBtn,
            uiRefs.downloadLink,
            uiRefs.checkBtn
        ];
        const cardControls = [...safeCardControls, uiRefs.changeSiteBtn];
        const wasFocusedInBanner = isFocusInside(uiRefs.banner, bannerControls, previousActive);
        const wasFocusedInCard = !wasFocusedInBanner && isFocusInside(uiRefs.card, cardControls, previousActive);
        const wasFocusedOnCheckFallback = wasFocusedInCard && (
            previousActive === uiRefs.updateBox ||
            previousActive === uiRefs.card
        );
        if (previousActive && !wasFocusedOnCheckFallback && previousActive !== uiRefs.checkBtn) {
            pendingCheckFocusRestore = false;
        }

        const message = buildUpdateMessage(state);
        const legacyInfo = state.legacy ? resolveLegacyInfo(state) : null;
        const showBannerError = state.state === 'error' && (bannerFlowActive || lastBannerVisible || state.fromBanner === true);
        const showBox = Boolean(message) && (
            state.manual !== false ||
            state.state === 'available' ||
            state.state === 'downloading' ||
            state.state === 'verifying' ||
            state.state === 'permission_required' ||
            state.state === 'installing' ||
            showBannerError
        );
        const showProgress = state.state === 'downloading' || state.state === 'verifying';
        const progressValue = state.state === 'verifying' ? 100 : Math.max(0, Math.min(100, Number(state.percent) || 0));
        const hasRetryVersion = Boolean(state.versionName || (showBannerError && !state.legacy && lastNativeVersionName));
        const showNativeInstall = !state.legacy && (
            state.state === 'available' ||
            state.state === 'installing' ||
            state.state === 'cancelled' ||
            (state.state === 'error' && hasRetryVersion)
        );
        const installLabel = state.state === 'installing'
            ? '重新安装'
            : (state.state === 'error' ? '重试更新' : '立即更新');
        const downloadHref = state.legacy ? resolveApkHref(state.path) : '';
        const showDownload = Boolean(downloadHref) && !legacyInfo?.hideDirectLink && (state.state === 'available' || state.state === 'error');
        const showCancel = !state.legacy && (state.state === 'downloading' || state.state === 'permission_required');

        const key = versionKey(state);
        const dismissed = key && readSession(DISMISSED_KEY) === key;
        const showBanner = Boolean(uiRefs.banner) && (
            state.state === 'downloading' ||
            state.state === 'verifying' ||
            state.state === 'permission_required' ||
            state.state === 'installing' ||
            (state.state === 'available' && !dismissed) ||
            showBannerError
        );
        const showBannerDismiss = showBanner && (
            state.state === 'available' ||
            state.state === 'installing' ||
            state.state === 'error'
        );

        setVisible(uiRefs.updateBox, showBox);
        if (uiRefs.updateText) uiRefs.updateText.textContent = message;
        setVisible(uiRefs.updateProgress, showProgress);
        if (uiRefs.updateProgress && showProgress) uiRefs.updateProgress.value = progressValue;
        setVisible(uiRefs.installBtn, showNativeInstall);
        if (uiRefs.installBtn && showNativeInstall) uiRefs.installBtn.textContent = installLabel;
        setVisible(uiRefs.downloadLink, showDownload);
        if (uiRefs.downloadLink && showDownload) uiRefs.downloadLink.setAttribute('href', downloadHref);
        setVisible(uiRefs.cancelBtn, showCancel);
        if (uiRefs.checkBtn) {
            uiRefs.checkBtn.disabled = state.state === 'checking'
                || state.state === 'downloading'
                || state.state === 'verifying'
                || state.state === 'permission_required';
        }

        setVisible(uiRefs.banner, showBanner);
        if (uiRefs.bannerText && showBanner) uiRefs.bannerText.textContent = message;
        setVisible(uiRefs.bannerProgress, showBanner && showProgress);
        if (uiRefs.bannerProgress && showBanner && showProgress) uiRefs.bannerProgress.value = progressValue;
        setVisible(uiRefs.bannerInstallBtn, showBanner && showNativeInstall);
        if (uiRefs.bannerInstallBtn && showBanner && showNativeInstall) uiRefs.bannerInstallBtn.textContent = installLabel;
        setVisible(uiRefs.bannerDownloadLink, showBanner && showDownload);
        if (uiRefs.bannerDownloadLink && showBanner && showDownload) uiRefs.bannerDownloadLink.setAttribute('href', downloadHref);
        setVisible(uiRefs.bannerCancelBtn, showBanner && showCancel);
        setVisible(uiRefs.bannerDismissBtn, showBannerDismiss);
        lastBannerVisible = showBanner;

        if (wasFocusedInBanner && !isControlActionable(previousActive, uiRefs.banner)) {
            pendingCheckFocusRestore = false;
            if (!showBanner || !focusFirstActionable(bannerControls, uiRefs.banner)) {
                focusControl(findPageFocusTarget());
            }
        } else if (wasFocusedInCard && !isControlActionable(previousActive, uiRefs.card)) {
            if (previousActive === uiRefs.checkBtn) {
                pendingCheckFocusRestore = true;
            }
            if (!focusFirstActionable(safeCardControls, uiRefs.card)) {
                focusSafeCardFallback();
            }
        } else if (pendingCheckFocusRestore && wasFocusedOnCheckFallback && isControlActionable(uiRefs.checkBtn, uiRefs.card)) {
            pendingCheckFocusRestore = false;
            focusControl(uiRefs.checkBtn);
        }
    }

    async function checkLegacyManifest(manual) {
        if (manual) {
            renderState({ state: 'checking', manual: true, legacy: true });
        }
        try {
            const response = await fetch(resolveManifestUrl(), {
                cache: 'no-store',
                credentials: 'same-origin'
            });
            if (!response || !response.ok) {
                if (manual) {
                    const msg = response && response.status === 404
                        ? '当前站点未提供 App 更新清单'
                        : `HTTP ${response?.status || 'error'}`;
                    renderState({ state: 'error', manual: true, legacy: true, error: msg });
                }
                return;
            }
            const data = await response.json();
            const flavor = currentFlavor();
            const entry = data && data.schema === 1 ? data[flavor] : null;
            if (!entry || !entry.versionName) {
                if (manual) {
                    renderState({ state: 'error', manual: true, legacy: true, error: '更新清单格式无效' });
                }
                return;
            }
            const localVersion = typeof app?.version === 'function' ? String(app.version() || '') : '';
            const safePath = safeApkPath(entry.path);
            if (safePath && compareSemver(entry.versionName, localVersion) > 0) {
                renderState({
                    state: 'available',
                    manual,
                    legacy: true,
                    flavor,
                    legacyNoDownload: isLegacyNoDownloadShell(localVersion),
                    stealthSite: isStealthSite(),
                    versionCode: entry.versionCode,
                    versionName: entry.versionName,
                    currentVersionName: localVersion,
                    size: entry.size,
                    path: safePath,
                    notes: String(data.notes || '').trim()
                });
            } else if (manual) {
                renderState({
                    state: 'up_to_date',
                    manual: true,
                    legacy: true,
                    currentVersionName: localVersion
                });
            }
        } catch (error) {
            if (manual) {
                renderState({
                    state: 'error',
                    manual: true,
                    legacy: true,
                    error: error?.message || '网络不可用'
                });
            }
        }
    }

    function triggerCheck(manual) {
        if (manual) writeSession(AUTO_CHECK_KEY, '1');
        if (hasNativeUpdater()) {
            try {
                app.checkAppUpdate(Boolean(manual));
            } catch (error) {
                if (manual) renderState({ state: 'error', manual: true, error: error?.message || '调用原生检查失败' });
            }
            return;
        }
        checkLegacyManifest(Boolean(manual));
    }

    function triggerStart(fromBanner = false) {
        if (!hasNativeUpdater()) return;
        bannerFlowActive = Boolean(fromBanner);
        try {
            app.startAppUpdate();
        } catch (error) {
            renderState({
                state: 'error',
                manual: true,
                fromBanner: Boolean(fromBanner),
                versionName: lastNativeVersionName || currentState?.versionName || '',
                error: error?.message || '启动更新失败'
            });
        }
    }

    function triggerCancel() {
        if (app && typeof app.cancelAppUpdate === 'function') {
            try {
                app.cancelAppUpdate();
            } catch { /* ignore */ }
        }
    }

    function dismissBanner() {
        const previousActive = document.activeElement || null;
        const bannerControls = [
            uiRefs?.bannerCancelBtn,
            uiRefs?.bannerInstallBtn,
            uiRefs?.bannerDownloadLink,
            uiRefs?.bannerDismissBtn
        ].filter(Boolean);
        const wasFocusedInBanner = isFocusInside(uiRefs?.banner, bannerControls, previousActive);
        if (currentState?.state === 'available') {
            const key = versionKey(currentState);
            if (key) writeSession(DISMISSED_KEY, key);
        }
        bannerFlowActive = false;
        lastBannerVisible = false;
        if (uiRefs?.banner) setVisible(uiRefs.banner, false);
        if (wasFocusedInBanner) {
            focusControl(findPageFocusTarget());
        }
    }

    function scheduleAutoCheck() {
        if (readSession(AUTO_CHECK_KEY) === '1') return;
        const run = () => {
            if (readSession(AUTO_CHECK_KEY) === '1') return;
            writeSession(AUTO_CHECK_KEY, '1');
            triggerCheck(false);
        };
        if (typeof window.whenAuthReady === 'function') {
            window.whenAuthReady(run);
        } else {
            run();
        }
    }

    function openChangeSiteModal(triggerEl) {
        if (typeof document.createElement !== 'function' || !document.body || typeof document.body.appendChild !== 'function') {
            if (typeof window.confirm === 'function' && window.confirm(CHANGE_SITE_MESSAGE)) {
                app.changeSite();
            }
            return;
        }

        const existing = document.getElementById('messageBoxModal');
        if (existing) {
            if (existing.parentNode?.removeChild) existing.parentNode.removeChild(existing);
            else existing.remove?.();
        }

        const previousFocus = triggerEl || document.activeElement || null;
        const modal = document.createElement('div');
        modal.id = 'messageBoxModal';
        modal.className = 'fixed inset-0 flex items-center justify-center z-[70]';
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        modal.setAttribute('aria-labelledby', 'androidChangeSiteTitle');
        modal.setAttribute('aria-describedby', 'androidChangeSiteDesc');
        modal.tabIndex = -1;
        modal.setAttribute('tabindex', '-1');
        if (modal.style) {
            modal.style.position = 'fixed';
            modal.style.top = '0';
            modal.style.right = '0';
            modal.style.bottom = '0';
            modal.style.left = '0';
            modal.style.display = 'flex';
            modal.style.alignItems = 'center';
            modal.style.justifyContent = 'center';
            modal.style.zIndex = '70';
            modal.style.padding = '16px';
            modal.style.background = 'rgba(4, 4, 10, 0.72)';
            modal.style.backdropFilter = 'blur(10px)';
            modal.style.webkitBackdropFilter = 'blur(10px)';
        }

        const dialog = document.createElement('div');
        dialog.className = 'modal-content relative w-full';
        if (dialog.style) {
            dialog.style.position = 'relative';
            dialog.style.width = '100%';
            dialog.style.maxWidth = '26rem';
            dialog.style.padding = '1.5rem';
            dialog.style.borderRadius = '22px';
            dialog.style.background = 'linear-gradient(160deg, rgba(26, 24, 46, 0.94), rgba(12, 12, 22, 0.96))';
            dialog.style.border = '1px solid var(--lt-line-strong, rgba(255, 255, 255, 0.16))';
            dialog.style.boxShadow = '0 40px 100px -30px rgba(0, 0, 0, 0.9), 0 0 0 1px rgba(139, 92, 246, 0.12), 0 0 80px -30px rgba(139, 92, 246, 0.45)';
            dialog.style.color = 'var(--lt-text, #eef0ff)';
        }

        const closeBtn = document.createElement('button');
        closeBtn.id = 'closeBoxModal';
        closeBtn.type = 'button';
        closeBtn.className = 'modal-close';
        closeBtn.setAttribute('aria-label', '关闭');
        closeBtn.textContent = '×';
        if (closeBtn.style) {
            closeBtn.style.position = 'absolute';
            closeBtn.style.top = '0.9rem';
            closeBtn.style.right = '1rem';
            closeBtn.style.background = 'transparent';
            closeBtn.style.border = 'none';
            closeBtn.style.cursor = 'pointer';
            closeBtn.style.lineHeight = '1';
            closeBtn.style.padding = '0.25rem';
            closeBtn.style.borderRadius = '9999px';
        }

        const title = document.createElement('h3');
        title.id = 'androidChangeSiteTitle';
        title.className = 'text-lg font-bold text-white mb-2';
        title.textContent = '更换网站地址';
        if (title.style) {
            title.style.margin = '0 0 0.5rem 0';
            title.style.paddingRight = '2rem';
            title.style.color = 'var(--lt-text, #eef0ff)';
        }

        const desc = document.createElement('p');
        desc.id = 'androidChangeSiteDesc';
        desc.className = 'text-sm text-gray-300 mb-5';
        desc.textContent = CHANGE_SITE_MESSAGE;
        if (desc.style) {
            desc.style.margin = '0 0 1.25rem 0';
            desc.style.lineHeight = '1.6';
            desc.style.color = 'var(--lt-muted, #a1a5c0)';
        }

        const actions = document.createElement('div');
        actions.className = 'flex justify-end gap-2';
        if (actions.style) {
            actions.style.display = 'flex';
            actions.style.justifyContent = 'flex-end';
            actions.style.flexWrap = 'wrap';
            actions.style.gap = '0.75rem';
        }

        const cancelBtn = document.createElement('button');
        cancelBtn.id = 'cancelBoxModal';
        cancelBtn.type = 'button';
        cancelBtn.className = 'lt-btn lt-btn-sm';
        cancelBtn.textContent = '取消';

        const confirmBtn = document.createElement('button');
        confirmBtn.id = 'confirmBoxModal';
        confirmBtn.type = 'button';
        confirmBtn.className = 'lt-btn lt-btn-sm lt-btn-danger';
        confirmBtn.textContent = '确定更换';
        if (confirmBtn.style) {
            confirmBtn.style.color = '#fecaca';
            confirmBtn.style.borderColor = 'rgba(248, 113, 113, 0.45)';
            confirmBtn.style.background = 'rgba(248, 113, 113, 0.16)';
        }

        actions.appendChild(cancelBtn);
        actions.appendChild(confirmBtn);
        dialog.appendChild(closeBtn);
        dialog.appendChild(title);
        dialog.appendChild(desc);
        dialog.appendChild(actions);
        modal.appendChild(dialog);

        const focusableButtons = [closeBtn, cancelBtn, confirmBtn];
        let closed = false;

        const restoreTriggerFocus = () => {
            if (!previousFocus || previousFocus.isConnected === false) return;
            if (isControlActionable(previousFocus, uiRefs?.card)) {
                focusControl(previousFocus);
            } else {
                focusSafeCardFallback();
            }
        };

        const closeModal = (restoreFocus = true) => {
            if (closed) return;
            closed = true;
            if (modal.parentNode?.removeChild) modal.parentNode.removeChild(modal);
            else modal.remove?.();
            if (restoreFocus) restoreTriggerFocus();
        };

        closeBtn.addEventListener('click', () => closeModal(true));
        cancelBtn.addEventListener('click', () => closeModal(true));
        confirmBtn.addEventListener('click', () => {
            closeModal(false);
            try {
                app.changeSite();
            } catch {
                restoreTriggerFocus();
            }
        });
        modal.addEventListener('click', event => {
            if (event?.target === modal) closeModal(true);
        });
        modal.addEventListener('keydown', event => {
            if (!event || closed) return;
            if (event.key === 'Escape') {
                event.preventDefault?.();
                event.stopImmediatePropagation?.();
                event.stopPropagation?.();
                closeModal(true);
                return;
            }
            if (event.key === 'Tab') {
                const idx = focusableButtons.indexOf(document.activeElement);
                event.preventDefault?.();
                event.stopImmediatePropagation?.();
                event.stopPropagation?.();
                if (event.shiftKey) {
                    const prevIdx = idx <= 0 ? focusableButtons.length - 1 : idx - 1;
                    focusControl(focusableButtons[prevIdx]);
                } else {
                    const nextIdx = idx < 0 || idx >= focusableButtons.length - 1 ? 0 : idx + 1;
                    focusControl(focusableButtons[nextIdx]);
                }
            }
        });

        document.body.appendChild(modal);
        focusControl(cancelBtn);
    }

    function start() {
        if (app && typeof app.siteUrl === 'function') {
            const card = document.getElementById('androidAppSettingsCard');
            const banner = document.getElementById('androidAppUpdateBanner');
            if (!card) return;
            try {
                const siteEl = card.querySelector('.android-app-site');
                const verEl = card.querySelector('.android-app-version');
                if (siteEl) siteEl.textContent = app.siteUrl();
                if (verEl) verEl.textContent = app.version();
            } catch { /* older app */ }
            const changeSiteBtn = card.querySelector('.android-app-change-site');
            changeSiteBtn?.addEventListener('click', () => openChangeSiteModal(changeSiteBtn));

            uiRefs = {
                card,
                descEl: card.querySelector('.android-app-desc-text'),
                updateBox: card.querySelector('.android-app-update-box'),
                updateText: card.querySelector('.android-app-update-text'),
                updateProgress: card.querySelector('.android-app-update-progress'),
                checkBtn: card.querySelector('.android-app-check-update'),
                installBtn: card.querySelector('.android-app-install-update'),
                downloadLink: card.querySelector('.android-app-download-update'),
                cancelBtn: card.querySelector('.android-app-cancel-update'),
                changeSiteBtn: card.querySelector('.android-app-change-site'),
                banner,
                bannerText: banner?.querySelector('.android-app-banner-text') || null,
                bannerProgress: banner?.querySelector('.android-app-banner-progress') || null,
                bannerInstallBtn: banner?.querySelector('.android-app-banner-install') || null,
                bannerDownloadLink: banner?.querySelector('.android-app-banner-download') || null,
                bannerCancelBtn: banner?.querySelector('.android-app-banner-cancel') || null,
                bannerDismissBtn: banner?.querySelector('.android-app-banner-dismiss') || null
            };

            if (uiRefs.descEl && currentFlavor() === 'tv') {
                uiRefs.descEl.textContent = '支持遥控器方向键操作与自动检查更新。';
            }

            uiRefs.checkBtn?.addEventListener('click', () => {
                if (document.activeElement === uiRefs.checkBtn) {
                    pendingCheckFocusRestore = true;
                }
                triggerCheck(true);
            });
            uiRefs.installBtn?.addEventListener('click', () => triggerStart(false));
            uiRefs.bannerInstallBtn?.addEventListener('click', () => triggerStart(true));
            uiRefs.cancelBtn?.addEventListener('click', triggerCancel);
            uiRefs.bannerCancelBtn?.addEventListener('click', triggerCancel);
            uiRefs.bannerDismissBtn?.addEventListener('click', dismissBanner);

            card.hidden = false;
            scheduleAutoCheck();
            return;
        }
        // 安卓手机、安卓电视和电脑上都显示（电脑上可以下载后用 U 盘装到电视）；按当前设备把推荐的那个标成主按钮
        const kind = deviceKind();
        if (kind === 'ios') return;
        const card = document.getElementById('androidAppDownloadCard');
        if (!card) return;
        for (const [selector, fallbackPath] of [
            ['.android-app-phone', '/download/LibreTV.apk'],
            ['.android-app-tv', '/download/LibreTV-TV.apk']
        ]) {
            const link = card.querySelector?.(selector);
            if (!link) continue;
            const rawHref = link.getAttribute?.('href') || fallbackPath;
            const resolvedHref = resolveApkHref(rawHref) || resolveApkHref(fallbackPath);
            if (resolvedHref) link.setAttribute?.('href', resolvedHref);
        }
        const recommended = kind === 'tv' ? '.android-app-tv' : kind === 'phone' ? '.android-app-phone' : '';
        if (recommended) {
            card.querySelector(recommended)?.classList.add('lt-btn-primary');
            card.querySelector('.android-app-hint').textContent = `已按当前设备推荐${kind === 'tv' ? '电视版' : '手机版'}。` + card.querySelector('.android-app-hint').textContent;
        } else {
            card.querySelector('.android-app-hint').textContent = '电视上可以用电视浏览器打开本站下载，或在电脑上下载后用 U 盘安装。' + card.querySelector('.android-app-hint').textContent;
        }
        card.hidden = false;
    }

    window.LibreTVAppUpdate = {
        onState(payload) {
            renderState(payload);
        }
    };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();

    window.AndroidAppHint = {
        isAndroidBrowser,
        deviceKind,
        compareSemver,
        parseCapabilities,
        safeApkPath,
        resolveSiteBasePath,
        resolveManifestUrl,
        resolveApkHref,
        isStealthSite,
        isLegacyNoDownloadShell
    };
})();
