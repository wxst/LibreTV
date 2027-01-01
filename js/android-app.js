// 首页设置里的安卓 App 卡片与自动更新：
// - 新版安卓壳（>= 1.2.5）：鉴权就绪后每会话自动检查一次，支持应用内下载、校验与覆盖安装。
// - 旧版安卓壳（1.2.3 / 1.2.4）：同源检查 /download/android-update.json，提示并引导下载升级到支持自动更新的新壳。
// - 普通安卓/电视/电脑浏览器：显示 App 下载入口（iOS 不显示）。
(() => {
    const app = window.LibreTVApp;
    const AUTO_CHECK_KEY = 'libretvAppUpdateAutoCheckedV1';
    const DISMISSED_KEY = 'libretvAppUpdateDismissedV1';
    const UPDATE_MANIFEST_URL = '/download/android-update.json';

    let uiRefs = null;
    let currentState = null;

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
        if (!/^\/download\/[^/]+\.apk$/i.test(value)) return '';
        return value;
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
                return `已打开系统安装器，请按提示完成 ${ver} 覆盖安装。`;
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

    function renderState(state) {
        currentState = state || null;
        if (!uiRefs || !state) return;

        const message = buildUpdateMessage(state);
        const showBox = Boolean(message) && (state.manual !== false || state.state === 'available' || state.state === 'downloading' || state.state === 'verifying' || state.state === 'permission_required' || state.state === 'installing');
        const showProgress = state.state === 'downloading' || state.state === 'verifying';
        const progressValue = state.state === 'verifying' ? 100 : Math.max(0, Math.min(100, Number(state.percent) || 0));
        const showNativeInstall = !state.legacy && (state.state === 'available' || state.state === 'cancelled' || (state.state === 'error' && Boolean(state.versionName)));
        const downloadPath = state.legacy ? safeApkPath(state.path) : '';
        const showDownload = Boolean(downloadPath) && (state.state === 'available' || state.state === 'error');
        const showCancel = !state.legacy && (state.state === 'downloading' || state.state === 'permission_required');

        setVisible(uiRefs.updateBox, showBox);
        if (uiRefs.updateText) uiRefs.updateText.textContent = message;
        setVisible(uiRefs.updateProgress, showProgress);
        if (uiRefs.updateProgress && showProgress) uiRefs.updateProgress.value = progressValue;
        setVisible(uiRefs.installBtn, showNativeInstall);
        setVisible(uiRefs.downloadLink, showDownload);
        if (uiRefs.downloadLink && downloadPath) uiRefs.downloadLink.setAttribute('href', downloadPath);
        setVisible(uiRefs.cancelBtn, showCancel);
        if (uiRefs.checkBtn) {
            uiRefs.checkBtn.disabled = state.state === 'checking' || state.state === 'downloading' || state.state === 'verifying';
        }

        const key = versionKey(state);
        const dismissed = key && readSession(DISMISSED_KEY) === key;
        const showBanner = Boolean(uiRefs.banner) && (
            state.state === 'downloading' ||
            state.state === 'verifying' ||
            state.state === 'permission_required' ||
            (state.state === 'available' && !dismissed)
        );
        setVisible(uiRefs.banner, showBanner);
        if (uiRefs.bannerText && showBanner) uiRefs.bannerText.textContent = message;
        setVisible(uiRefs.bannerProgress, showBanner && showProgress);
        if (uiRefs.bannerProgress && showBanner && showProgress) uiRefs.bannerProgress.value = progressValue;
        setVisible(uiRefs.bannerInstallBtn, showBanner && showNativeInstall);
        setVisible(uiRefs.bannerDownloadLink, showBanner && showDownload);
        if (uiRefs.bannerDownloadLink && downloadPath) uiRefs.bannerDownloadLink.setAttribute('href', downloadPath);
        setVisible(uiRefs.bannerCancelBtn, showBanner && showCancel);
        setVisible(uiRefs.bannerDismissBtn, showBanner && state.state === 'available');
    }

    async function checkLegacyManifest(manual) {
        if (manual) {
            renderState({ state: 'checking', manual: true, legacy: true });
        }
        try {
            const response = await fetch(UPDATE_MANIFEST_URL, { cache: 'no-store' });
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

    function triggerStart() {
        if (!hasNativeUpdater()) return;
        try {
            app.startAppUpdate();
        } catch (error) {
            renderState({ state: 'error', manual: true, error: error?.message || '启动更新失败' });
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
        const key = versionKey(currentState);
        if (key) writeSession(DISMISSED_KEY, key);
        if (uiRefs?.banner) setVisible(uiRefs.banner, false);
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
            card.querySelector('.android-app-change-site')?.addEventListener('click', () => {
                if (window.confirm('更换网站地址后会回到地址输入页面，确定吗？')) app.changeSite();
            });

            uiRefs = {
                card,
                updateBox: card.querySelector('.android-app-update-box'),
                updateText: card.querySelector('.android-app-update-text'),
                updateProgress: card.querySelector('.android-app-update-progress'),
                checkBtn: card.querySelector('.android-app-check-update'),
                installBtn: card.querySelector('.android-app-install-update'),
                downloadLink: card.querySelector('.android-app-download-update'),
                cancelBtn: card.querySelector('.android-app-cancel-update'),
                banner,
                bannerText: banner?.querySelector('.android-app-banner-text') || null,
                bannerProgress: banner?.querySelector('.android-app-banner-progress') || null,
                bannerInstallBtn: banner?.querySelector('.android-app-banner-install') || null,
                bannerDownloadLink: banner?.querySelector('.android-app-banner-download') || null,
                bannerCancelBtn: banner?.querySelector('.android-app-banner-cancel') || null,
                bannerDismissBtn: banner?.querySelector('.android-app-banner-dismiss') || null
            };

            uiRefs.checkBtn?.addEventListener('click', () => triggerCheck(true));
            uiRefs.installBtn?.addEventListener('click', triggerStart);
            uiRefs.bannerInstallBtn?.addEventListener('click', triggerStart);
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
        safeApkPath
    };
})();
