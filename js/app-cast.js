// 投屏到电视：只在 LibreTV 安卓 App 里可用（浏览器不能发现局域网里的电视）。
// 网页通过 window.LibreTVApp 调用 App 的原生代码（DLNA 查找 / 遥控），App 把结果回调到 window.LibreTVCast。
(() => {
    const app = window.LibreTVApp;
    const isApp = Boolean(app && typeof app.discover === 'function' && typeof app.control === 'function');

    const STOP_TIMEOUT_MS = 5000;
    const PROTECTED_PROXY_WARNING = '当前视频走受密码保护的 /proxy/ 地址，电视端无登录 Cookie 无法直接拉取，请改用直链资源或关闭访问密码';
    const state = { devices: [], searching: false, device: null, source: null, paused: false, busy: false, error: '' };
    let panel = null;
    let panelPreviousFocus = null;
    let bar = null;
    let onStarted = null;
    let pendingFollow = null;
    let stopTimer = null;
    let commandSeq = 0;
    let inFlightSeq = 0;
    let inFlightDeviceId = '';
    let inFlightAction = '';
    let castWarning = '';
    let controlSupportsSeq = isApp && !isLegacyControlVersion() && app.control.length !== 5;

    function isLegacyControlVersion() {
        if (typeof app?.version !== 'function') return false;
        try {
            const match = String(app.version() || '').match(/^(\d+)\.(\d+)\.(\d+)/);
            if (!match) return false;
            const [major, minor, patch] = match.slice(1).map(Number);
            if (major !== 1) return major < 1;
            if (minor !== 2) return minor < 2;
            return patch < 3;
        } catch {
            return false;
        }
    }

    function isControlSignatureError(error) {
        const msg = String(error?.message || error || '');
        return /method not found|no matching method|wrong number of arguments|incompatible parameter count|parameter count|argument count|signature|overload|can't be invoked/i.test(msg);
    }

    function resetInFlight() {
        inFlightSeq = 0;
        inFlightDeviceId = '';
        inFlightAction = '';
    }

    function invokeNativeControl(deviceId, action, url, title, seconds, seq) {
        if (controlSupportsSeq) {
            try {
                app.control(deviceId, action, url, title, seconds, seq);
                return;
            } catch (error) {
                if (!isControlSignatureError(error)) throw error;
                controlSupportsSeq = false;
            }
        }
        app.control(deviceId, action, url, title, seconds);
    }

    const escapeText = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

    function absoluteUrl(url) {
        try { return new URL(url, window.location.href).href; } catch { return ''; }
    }

    function isProtectedSameOriginProxyUrl(rawUrl) {
        const resolved = absoluteUrl(rawUrl);
        if (!resolved) return false;
        try {
            const parsed = new URL(resolved);
            const rawPrefix = typeof window !== 'undefined' && typeof window.SourceUtils?.resolveAppPath === 'function'
                ? window.SourceUtils.resolveAppPath('proxy/')
                : '/proxy/';
            const proxyPrefix = rawPrefix.endsWith('/') ? rawPrefix : `${rawPrefix}/`;
            if (parsed.origin !== window.location.origin || (!parsed.pathname.startsWith(proxyPrefix) && !parsed.pathname.startsWith('/proxy/'))) return false;
            return Boolean(window.isPasswordProtected?.() || window.__ENV__?.PASSWORD_PROTECTED);
        } catch {
            return false;
        }
    }

    function clearStopTimer() {
        if (stopTimer !== null) {
            clearTimeout(stopTimer);
            stopTimer = null;
        }
    }

    function forceDisconnectLocal(notice = '电视未响应，已在本地断开投屏') {
        clearStopTimer();
        pendingFollow = null;
        resetInFlight();
        castWarning = '';
        state.busy = false;
        state.device = null;
        state.source = null;
        state.paused = false;
        state.error = '';
        renderBar();
        if (notice) window.showToast?.(notice, 'warning');
    }

    // ---- 选择电视的面板 ----
    function renderPanel() {
        if (!panel) return;
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        const listEl = panel.querySelector('.cast-panel-list');
        const retryBtn = panel.querySelector('.cast-panel-retry');
        const closeBtn = panel.querySelector('.cast-panel-close');
        const focusWasInList = Boolean(active && listEl?.contains?.(active));
        const activeDeviceIndex = focusWasInList ? active.closest?.('.cast-device')?.dataset?.index : null;
        const focusWasOnRetry = Boolean(active && retryBtn && (active === retryBtn || retryBtn.contains?.(active)));

        const list = state.devices.map((device, index) => `
            <button type="button" class="cast-device${state.device?.id === device.id ? ' is-active' : ''}" data-index="${index}">
                <span class="cast-device-name">${escapeText(device.name)}</span>
                ${device.model ? `<span class="cast-device-model">${escapeText(device.model)}</span>` : ''}
            </button>`).join('');
        let status = '';
        if (state.searching) status = '<span class="cast-spinner" aria-hidden="true"></span>正在查找同一 Wi-Fi 下的电视…';
        else if (state.error) status = escapeText(state.error);
        else if (!state.devices.length) status = '没有找到支持 DLNA 的电视或盒子。请确认设备已开机、和手机连着同一个 Wi-Fi、打开了投屏功能，然后点「重新查找」。<br>Apple TV 和 Mac 只支持苹果的 AirPlay，不支持 DLNA，这里搜不到。';
        else status = '选择要投屏的电视：';
        panel.querySelector('.cast-panel-status').innerHTML = status;
        listEl.innerHTML = list;
        retryBtn.disabled = state.searching;

        if (!panel.hidden && (focusWasInList || (focusWasOnRetry && retryBtn.disabled))) {
            let nextFocus = null;
            if (focusWasInList && activeDeviceIndex !== null && activeDeviceIndex !== undefined) {
                nextFocus = listEl.querySelector?.(`.cast-device[data-index="${activeDeviceIndex}"]`) || listEl.querySelector?.('.cast-device');
            } else if (focusWasInList) {
                nextFocus = listEl.querySelector?.('.cast-device');
            }
            if (!nextFocus && retryBtn && !retryBtn.disabled) nextFocus = retryBtn;
            if (!nextFocus) nextFocus = closeBtn || panel.querySelector?.('.cast-panel');
            focusCastElement(nextFocus);
        }
    }

    function focusCastElement(element) {
        if (!element || typeof element.focus !== 'function') return;
        try { element.focus({ preventScroll: true }); } catch {
            try { element.focus(); } catch { /* ignore focus errors */ }
        }
    }

    function isCastFocusTargetVisible(element) {
        if (!element || element.isConnected === false) return false;
        const checker = typeof window !== 'undefined'
            && (typeof window.SourceUtils?.isElementVisible === 'function'
                ? window.SourceUtils.isElementVisible
                : (typeof window.isElementVisible === 'function' ? window.isElementVisible : null));
        if (checker) {
            let node = element;
            while (node && node.nodeType !== 9) {
                if (!checker(node)) return false;
                node = node.parentElement;
            }
            return true;
        }
        return !element.hidden && !element.closest?.('[hidden]');
    }

    function openPanel(source, started) {
        if (!isApp) return;
        const wasHidden = !panel || panel.hidden;
        if (wasHidden && typeof document !== 'undefined') {
            const active = document.activeElement;
            panelPreviousFocus = active && (!panel || !panel.contains?.(active)) && typeof active.focus === 'function' ? active : null;
        }
        state.source = source;
        onStarted = started || null;
        if (!panel) {
            panel = document.createElement('div');
            panel.className = 'cast-panel-backdrop';
            panel.innerHTML = `
                <div class="cast-panel" role="dialog" aria-modal="true" aria-label="投屏到电视">
                    <div class="cast-panel-head">
                        <strong>投屏到电视</strong>
                        <button type="button" class="cast-panel-close" aria-label="关闭">✕</button>
                    </div>
                    <p class="cast-panel-status" aria-live="polite"></p>
                    <div class="cast-panel-list"></div>
                    <div class="cast-panel-foot">
                        <button type="button" class="lt-btn lt-btn-sm cast-panel-retry">重新查找</button>
                        <span>电视直接播放视频，手机可以锁屏；投屏时去广告不生效。</span>
                    </div>
                </div>`;
            panel.addEventListener('click', event => {
                if (event.target === panel || event.target.closest('.cast-panel-close')) closePanel();
                else if (event.target.closest('.cast-panel-retry')) discover();
                else {
                    const item = event.target.closest('.cast-device');
                    if (item) castTo(state.devices[Number(item.dataset.index)]);
                }
            });
            panel.addEventListener('keydown', event => {
                if (!panel || panel.hidden) return;
                if (event.key === 'Escape') {
                    event.preventDefault?.();
                    event.stopPropagation?.();
                    closePanel();
                    return;
                }
                if (event.key === 'Tab' && typeof panel.querySelectorAll === 'function') {
                    const focusable = Array.from(panel.querySelectorAll('button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'))
                        .filter(el => el && !el.hidden);
                    if (focusable.length) {
                        const first = focusable[0];
                        const last = focusable[focusable.length - 1];
                        const active = document.activeElement;
                        if (event.shiftKey && (active === first || !panel.contains?.(active))) {
                            event.preventDefault?.();
                            focusCastElement(last);
                        } else if (!event.shiftKey && active === last) {
                            event.preventDefault?.();
                            focusCastElement(first);
                        }
                    }
                    event.stopPropagation?.();
                    return;
                }
                if (!event.ctrlKey && !event.metaKey) {
                    event.stopPropagation?.();
                }
            });
            document.body.appendChild(panel);
        }
        panel.hidden = false;
        renderPanel();
        if (wasHidden) {
            const firstTarget = panel.querySelector?.('.cast-device') || panel.querySelector?.('.cast-panel-close');
            focusCastElement(firstTarget);
        }
        discover();
    }

    function closePanel() {
        const wasOpen = Boolean(panel && !panel.hidden);
        if (panel) panel.hidden = true;
        const target = panelPreviousFocus;
        panelPreviousFocus = null;
        if (wasOpen && isCastFocusTargetVisible(target)) {
            focusCastElement(target);
        }
    }

    function discover() {
        if (state.searching) return;
        state.searching = true;
        state.error = '';
        renderPanel();
        try { app.discover(); } catch (error) { onDevices({ devices: [], error: `查找失败：${error.message}` }); }
    }

    function onDevices(result) {
        state.searching = false;
        state.devices = Array.isArray(result?.devices) ? result.devices : [];
        state.error = result?.error || '';
        renderPanel();
    }

    // ---- 遥控 ----
    function send(action, extra = {}) {
        if (!state.device) return;
        const deviceId = state.device.id;
        commandSeq++;
        const seq = commandSeq;
        inFlightSeq = seq;
        inFlightDeviceId = deviceId;
        inFlightAction = action;
        state.busy = true;
        renderBar();
        const source = state.source || {};
        try {
            invokeNativeControl(deviceId, action, extra.url || source.url || '', extra.title || source.title || '', Number(extra.seconds || 0), seq);
        } catch (error) {
            onResult({ action, deviceId, seq, ok: false, error: error.message });
        }
    }

    function stopPreviousDevice(device, source) {
        if (!device?.id) return;
        commandSeq++;
        const stopSeq = commandSeq;
        try {
            invokeNativeControl(
                device.id,
                'stop',
                source?.url || '',
                source?.title || '',
                0,
                stopSeq
            );
        } catch {
            // Best-effort stop for the previous device; never block switching to the new device.
        }
    }

    function castTo(device, source = state.source) {
        if (!device || !source?.url) return;
        clearStopTimer();
        const prevDevice = state.device;
        const prevSource = state.source;
        const isSwitchingDevice = Boolean(prevDevice && prevDevice.id !== device.id);
        const shouldStopPrev = isSwitchingDevice
            && !(inFlightAction === 'stop' && inFlightDeviceId === prevDevice.id);
        if (isSwitchingDevice) {
            pendingFollow = null;
            resetInFlight();
        }
        state.device = device;
        state.source = source;
        state.paused = false;
        state.error = '';
        castWarning = isProtectedSameOriginProxyUrl(source.url) ? PROTECTED_PROXY_WARNING : '';
        if (castWarning) {
            window.showToast?.(castWarning, 'warning');
        }
        if (shouldStopPrev) {
            stopPreviousDevice(prevDevice, prevSource);
        }
        send('play', { url: absoluteUrl(source.url), title: source.title, seconds: source.position || 0 });
        closePanel();
        if (state.device) {
            renderBar(castWarning ? `正在连接「${device.name}」…（${castWarning}）` : `正在连接「${device.name}」…`);
        }
    }

    function stop() {
        if (!state.device) return;
        pendingFollow = null;
        clearStopTimer();
        const stoppingDevice = state.device;
        send('stop');
        const stopSeq = commandSeq;
        if (state.device === stoppingDevice && state.busy) {
            stopTimer = setTimeout(() => {
                stopTimer = null;
                if (state.device === stoppingDevice && commandSeq === stopSeq && inFlightSeq === stopSeq) {
                    forceDisconnectLocal('电视未响应，已在本地断开投屏');
                }
            }, STOP_TIMEOUT_MS);
        }
    }

    function flushPendingFollow() {
        if (!pendingFollow || !state.device || state.busy) return;
        const next = pendingFollow;
        pendingFollow = null;
        castTo(state.device, next);
    }

    function onResult(result) {
        if (!state.device) {
            clearStopTimer();
            state.busy = false;
            resetInFlight();
            pendingFollow = null;
            return;
        }
        const hasDeviceId = Boolean(result && typeof result.deviceId === 'string');
        const hasSeq = Boolean(
            result
            && result.seq !== undefined
            && result.seq !== null
            && result.seq !== ''
            && typeof result.seq !== 'boolean'
            && Number.isFinite(Number(result.seq))
        );
        if (hasDeviceId && result.deviceId !== state.device.id) {
            return;
        }
        if (hasSeq) {
            const resultSeq = Number(result.seq);
            if (!inFlightSeq || resultSeq !== inFlightSeq) return;
            if (inFlightDeviceId && hasDeviceId && result.deviceId !== inFlightDeviceId) return;
        } else {
            if (result?.action === 'stop' && inFlightAction !== 'stop') return;
            if (inFlightAction && result?.action && result.action !== inFlightAction) return;
        }
        if (result?.action === 'stop') {
            forceDisconnectLocal(result?.ok ? '' : '电视未响应，已在本地断开投屏');
            return;
        }
        state.busy = false;
        resetInFlight();
        if (!result?.ok) {
            const message = result?.error || '电视没有响应';
            if (result?.action === 'play') {
                const device = state.device;
                clearStopTimer();
                pendingFollow = null;
                castWarning = '';
                state.device = null;
                renderBar();
                window.showToast?.(`投屏到「${device?.name || '电视'}」失败：${message}`, 'error');
            } else {
                window.showToast?.(`电视没有响应：${message}`, 'error');
                renderBar();
                flushPendingFollow();
            }
            return;
        }
        if (result.action === 'play') {
            state.paused = false;
            onStarted?.(state.device);
        } else if (result.action === 'pause') state.paused = true;
        else if (result.action === 'resume') state.paused = false;
        renderBar();
        flushPendingFollow();
    }

    // ---- 播放器下方的投屏状态条 ----
    function renderBar(message) {
        if (!state.device) {
            bar?.remove();
            bar = null;
            return;
        }
        if (!bar) {
            bar = document.createElement('div');
            bar.className = 'cast-bar player-container';
            bar.addEventListener('click', event => {
                const button = event.target.closest('button[data-cast]');
                if (!button) return;
                const action = button.dataset.cast;
                if (state.busy && action !== 'stop') return;
                if (action === 'toggle') send(state.paused ? 'resume' : 'pause');
                else if (action === 'stop') stop();
                else if (action === 'switch') {
                    pendingFollow = null;
                    openPanel(state.source, onStarted);
                }
            });
            const anchor = document.getElementById('playerStage') || document.getElementById('playerContainer');
            if (anchor?.parentNode) anchor.parentNode.insertBefore(bar, anchor.nextSibling);
            else document.body.appendChild(bar);
        }
        const title = state.source?.title ? `：${escapeText(state.source.title)}` : '';
        const warningSuffix = !message && castWarning ? `（${escapeText(castWarning)}）` : '';
        bar.innerHTML = `
            <span class="cast-bar-text">📺 ${message ? escapeText(message) : `正在「${escapeText(state.device.name)}」上播放${title}${warningSuffix}`}</span>
            <span class="cast-bar-actions">
                <button type="button" data-cast="toggle" ${state.busy ? 'disabled' : ''}>${state.paused ? '继续' : '暂停'}</button>
                <button type="button" data-cast="switch" ${state.busy ? 'disabled' : ''}>换设备</button>
                <button type="button" data-cast="stop">停止投屏</button>
            </span>`;
    }

    // 投屏期间换集：电视跟着播放新的一集（正在投屏/忙碌时串行排队，仅保留最新待切换剧集）
    function follow(source) {
        if (!state.device || !source?.url) return;
        const nextSource = { ...source, position: 0 };
        if (state.busy) {
            if (inFlightAction === 'stop') return;
            pendingFollow = nextSource;
            const hint = nextSource.title ? `将在当前指令完成后切换到：${nextSource.title}` : '将在当前指令完成后切换剧集';
            renderBar(hint);
            return;
        }
        castTo(state.device, nextSource);
    }

    function keepScreenOn(on) {
        try { app?.keepScreenOn?.(Boolean(on)); } catch { /* older app */ }
    }

    window.LibreTVCast = {
        isApp,
        open: openPanel,
        close: closePanel,
        follow,
        stop,
        keepScreenOn,
        get active() { return Boolean(state.device); },
        onDevices,
        onResult
    };
    window.AppCast = Object.assign(window.AppCast || {}, { closePanel });
})();
