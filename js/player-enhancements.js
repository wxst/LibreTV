// Player conveniences: episode labels, remembered playback speed, an in-player
// episode drawer (usable in fullscreen) and the next-episode countdown card.
(() => {
    const RATE_STORAGE_KEY = 'libretvPlaybackRate';
    const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
    const NEXT_CARD_MAX_SECONDS = 10;
    const NEXT_CARD_MIN_DURATION = 30;
    const PLAYER_INTERACTIVE_EXCLUDED_SELECTOR = [
        '#modal',
        '.player-fullscreen-modal',
        '.mobile-fullscreen-header',
        '.mobile-fullscreen-footer',
        '.player-interrupted-notice',
        '.player-episode-drawer',
        '.player-next-card',
        '.player-shortcut-help',
        '.player-stats-panel',
        '.danmaku-panel',
        '.player-top-actions',
        '.art-state',
        '.art-controls',
        '.art-setting',
        '.art-settings',
        '.art-info',
        '[data-video-interactive="true"]'
    ].join(', ');

    function getBaseOrigin() {
        return (typeof location !== 'undefined' && location?.origin && location.origin !== 'null')
            ? location.origin
            : 'http://localhost';
    }

    function parseProxyUrl(url) {
        if (typeof window !== 'undefined' && typeof window.SourceUtils?.parseProxyUrl === 'function') {
            return window.SourceUtils.parseProxyUrl(url);
        }
        // Standalone fallback for cast.html and isolated VM tests without js/config.js.
        const raw = String(url || '').trim();
        if (!raw) return null;
        const rawOrigin = (typeof location !== 'undefined' && location?.origin && location.origin !== 'null')
            ? location.origin
            : '';
        let origin = '';
        if (rawOrigin) {
            try {
                const originUrl = new URL(rawOrigin);
                if (originUrl.protocol === 'http:' || originUrl.protocol === 'https:') origin = originUrl.origin;
            } catch {}
        }
        if (!origin && /^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(raw)) return null;
        const parseBase = origin || 'http://libretv.local';
        let parsed;
        try {
            parsed = new URL(raw, parseBase);
        } catch {
            return null;
        }
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin !== parseBase) return null;
        if (!parsed.pathname.startsWith('/proxy/')) return null;
        const encoded = parsed.pathname.slice('/proxy/'.length);
        if (!encoded) return null;
        try {
            const targetUrl = decodeURIComponent(encoded);
            if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return null;
            return {
                proxyUrl: origin ? parsed.href : (parsed.pathname + parsed.search + parsed.hash),
                targetUrl,
                search: parsed.search,
                hash: parsed.hash
            };
        } catch {
            return null;
        }
    }

    function isM3u8Url(url) {
        const raw = String(url || '').trim();
        if (!raw) return false;
        const proxied = parseProxyUrl(raw);
        const candidate = proxied ? proxied.targetUrl : raw;
        try {
            return /\.m3u8$/i.test(new URL(candidate, getBaseOrigin()).pathname);
        } catch {
            return /\.m3u8(?:[?#]|$)/i.test(candidate);
        }
    }

    function fetchCredentialsFor(targetUrl) {
        const raw = String(targetUrl || '').trim();
        if (raw.startsWith('/proxy/') || parseProxyUrl(raw)) return 'same-origin';
        try {
            const origin = (typeof location !== 'undefined' && location?.origin && location.origin !== 'null')
                ? location.origin
                : '';
            if (origin && new URL(raw, origin).origin === origin) return 'same-origin';
        } catch {}
        return 'omit';
    }

    const escapeHtml = value => {
        const shared = typeof window !== 'undefined' && (window.SourceUtils?.escapeHtml || window.escapeHtml || window.escapeHtmlAttr);
        if (typeof shared === 'function') return shared(value);
        // Standalone fallback for cast.html and isolated VM tests without js/config.js.
        return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
    };

    // Names such as "第01集", "EP1" or "1" add nothing to the number; anything
    // else (dated variety episodes, "上/下", versions) is worth showing.
    function episodeLabel(index, name) {
        const number = index + 1;
        const text = String(name || '').trim();
        if (!text) return { number, title: '' };
        const plain = /^(?:第\s*)?(?:ep|e)?\s*0*(\d+)\s*(?:集|话|話|回|期)?$/i.exec(text);
        if (plain && Number(plain[1]) === number) return { number, title: '' };
        return { number, title: text };
    }

    function shouldMuteAfterPlayRejection(error) {
        // Only an autoplay-policy block justifies muting. AbortError means the
        // play() call was interrupted by a newer load (fast episode switching).
        return error?.name === 'NotAllowedError';
    }

    function clampSeek(current, delta, duration) {
        const target = Number(current || 0) + delta;
        const max = Number.isFinite(duration) && duration > 0 ? Math.max(0, duration - 0.5) : target;
        return Math.max(0, Math.min(max, target));
    }

    function readStoredRate(storage = window.localStorage) {
        try {
            const rate = Number(storage.getItem(RATE_STORAGE_KEY));
            return PLAYBACK_RATES.includes(rate) ? rate : 1;
        } catch {
            return 1;
        }
    }

    function storeRate(rate, storage = window.localStorage) {
        if (!PLAYBACK_RATES.includes(Number(rate))) return;
        try { storage.setItem(RATE_STORAGE_KEY, String(Number(rate))); } catch {}
    }

    function rateLabel(rate) {
        return Number(rate) === 1 ? '倍速' : `${Number(rate)}x`;
    }

    function nextCardThreshold(duration) {
        if (!Number.isFinite(duration) || duration < NEXT_CARD_MIN_DURATION) return 0;
        return Math.min(NEXT_CARD_MAX_SECONDS, duration * 0.15);
    }

    function episodeListMarkup({ episodes, names, current, reversed }) {
        const order = (episodes || []).map((_, index) => index);
        if (reversed) order.reverse();
        const labels = order.map(index => ({ index, ...episodeLabel(index, (names || [])[index]) }));
        const withTitles = labels.some(item => item.title);
        return `
            <div class="player-episode-drawer-list ${withTitles ? 'is-titled' : ''}">
                ${labels.map(item => `
                    <button type="button" class="player-episode-item ${item.index === current ? 'is-current' : ''}"
                            data-episode-index="${item.index}" title="${escapeHtml(item.title || `第 ${item.number} 集`)}"
                            ${item.index === current ? 'aria-current="true"' : ''}>
                        <span class="player-episode-number">${item.number}</span>${item.title ? `<span class="player-episode-title">${escapeHtml(item.title)}</span>` : ''}
                    </button>`).join('')}
            </div>`;
    }

    // Always-visible episode column used beside the player on wide screens.
    function createEpisodeList({ container, getEpisodes, getNames, getIndex, isReversed, onSelect }) {
        function render() {
            const episodes = getEpisodes() || [];
            container.innerHTML = `
                <div class="player-episode-panel">
                    <div class="player-episode-drawer-head"><strong>选集</strong><span>共 ${episodes.length} 集</span></div>
                    ${episodeListMarkup({ episodes, names: getNames(), current: getIndex(), reversed: isReversed?.() })}
                </div>`;
            const currentItem = container.querySelector('.is-current');
            const list = container.querySelector('.player-episode-drawer-list');
            if (currentItem && list) {
                list.scrollTop = Math.max(0, currentItem.offsetTop - list.offsetTop - list.clientHeight / 2 + currentItem.offsetHeight / 2);
            }
        }
        const onClick = event => {
            const item = event.target.closest('[data-episode-index]');
            if (item) onSelect(Number(item.dataset.episodeIndex));
        };
        container.addEventListener('click', onClick);
        return {
            render,
            destroy() {
                container.removeEventListener('click', onClick);
                container.innerHTML = '';
            }
        };
    }

    function focusElement(element) {
        if (!element || typeof element.focus !== 'function') return;
        try { element.focus({ preventScroll: true }); } catch {
            try { element.focus(); } catch { /* ignore focus errors */ }
        }
    }

    function isFocusTargetVisible(element) {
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
        if (element.hidden || element.closest?.('[hidden]')) return false;
        if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
            try {
                let node = element;
                while (node && node.nodeType !== 9) {
                    const style = window.getComputedStyle(node);
                    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
                    node = node.parentElement;
                }
            } catch { /* ignore in minimal hosts */ }
        }
        return true;
    }

    // Episode list overlay that lives inside the player so it also works in fullscreen.
    function createEpisodeDrawer({ host, getEpisodes, getNames, getIndex, isReversed, onSelect }) {
        const drawer = document.createElement('div');
        drawer.className = 'player-episode-drawer';
        drawer.hidden = true;
        drawer.dataset.videoInteractive = 'true';
        drawer.setAttribute('role', 'dialog');
        drawer.setAttribute('aria-label', '选集');
        host.appendChild(drawer);
        let previousFocus = null;

        function render() {
            const episodes = getEpisodes() || [];
            drawer.innerHTML = `
                <div class="player-episode-drawer-head">
                    <strong>选集</strong><span>共 ${episodes.length} 集</span>
                    <button type="button" class="player-episode-drawer-close" aria-label="关闭选集">✕</button>
                </div>
                ${episodeListMarkup({ episodes, names: getNames(), current: getIndex(), reversed: isReversed?.() })}`;
        }

        function open() {
            const wasHidden = drawer.hidden;
            if (wasHidden && typeof document !== 'undefined') {
                const active = document.activeElement;
                previousFocus = active && !drawer.contains?.(active) && typeof active.focus === 'function' ? active : null;
            }
            render();
            drawer.hidden = false;
            host.classList.add('player-episode-drawer-open');
            const currentItem = drawer.querySelector('.is-current');
            currentItem?.scrollIntoView?.({ block: 'center' });
            if (wasHidden) {
                focusElement(currentItem || drawer.querySelector('.player-episode-drawer-close'));
            }
        }

        function close({ restoreFocus = true } = {}) {
            const wasOpen = !drawer.hidden;
            drawer.hidden = true;
            host.classList.remove('player-episode-drawer-open');
            const target = previousFocus;
            previousFocus = null;
            if (restoreFocus && wasOpen && isFocusTargetVisible(target)) {
                focusElement(target);
            }
        }

        const onClick = event => {
            event.stopPropagation();
            if (event.target.closest('.player-episode-drawer-close')) {
                close();
                return;
            }
            const item = event.target.closest('[data-episode-index]');
            if (!item) return;
            close({ restoreFocus: false });
            onSelect(Number(item.dataset.episodeIndex));
        };
        const onKeyDown = event => {
            if (drawer.hidden) return;
            if (event.key === 'Escape') {
                event.preventDefault?.();
                event.stopPropagation();
                close();
                return;
            }
            if (!event.ctrlKey && !event.metaKey) {
                event.stopPropagation();
            }
        };
        drawer.addEventListener('click', onClick);
        drawer.addEventListener('keydown', onKeyDown);

        return {
            element: drawer,
            open,
            close,
            toggle() { if (drawer.hidden) open(); else close(); },
            refresh() { if (!drawer.hidden) render(); },
            get isOpen() { return !drawer.hidden; },
            destroy() {
                close({ restoreFocus: false });
                drawer.removeEventListener('click', onClick);
                drawer.removeEventListener('keydown', onKeyDown);
                host.classList.remove('player-episode-drawer-open');
                drawer.remove();
            }
        };
    }

    // "Next episode in N s" card shown during the last seconds of an episode.
    function createNextEpisodeCard({ host, video, getNext, isEnabled, onPlayNext, getEndTime }) {
        const card = document.createElement('div');
        card.className = 'player-next-card';
        card.hidden = true;
        card.dataset.videoInteractive = 'true';
        card.setAttribute('role', 'status');
        host.appendChild(card);
        let dismissed = false;

        function hide() {
            card.hidden = true;
        }

        function update() {
            const next = getNext();
            const duration = Number(video.duration);
            const endTime = Number(getEndTime?.() ?? duration);
            const threshold = nextCardThreshold(duration);
            const remaining = endTime - Number(video.currentTime || 0);
            if (!next || !isEnabled() || dismissed || !threshold || remaining > threshold || remaining <= 0 || video.paused) {
                hide();
                return;
            }
            const seconds = Math.max(1, Math.ceil(remaining));
            const label = next.title ? `第 ${next.number} 集 · ${next.title}` : `第 ${next.number} 集`;
            if (card.hidden || card.dataset.label !== label) {
                card.dataset.label = label;
                card.innerHTML = `
                    <div class="player-next-card-text">
                        <span class="player-next-card-count"></span>
                        <strong>${escapeHtml(label)}</strong>
                    </div>
                    <div class="player-next-card-actions">
                        <button type="button" data-next-action="play">立即播放</button>
                        <button type="button" data-next-action="cancel">取消</button>
                    </div>`;
            }
            card.querySelector('.player-next-card-count').textContent = `${seconds} 秒后播放`;
            card.hidden = false;
        }

        const onClick = event => {
            event.stopPropagation();
            const action = event.target.closest('[data-next-action]')?.dataset.nextAction;
            if (action === 'cancel') {
                dismissed = true;
                hide();
            } else if (action === 'play') {
                hide();
                onPlayNext();
            }
        };
        card.addEventListener('click', onClick);
        video.addEventListener('timeupdate', update);
        video.addEventListener('pause', update);
        video.addEventListener('seeking', update);

        return {
            element: card,
            // A new episode starts with the countdown enabled again.
            reset() { dismissed = false; hide(); },
            get dismissed() { return dismissed; },
            destroy() {
                card.removeEventListener('click', onClick);
                video.removeEventListener('timeupdate', update);
                video.removeEventListener('pause', update);
                video.removeEventListener('seeking', update);
                card.remove();
            }
        };
    }

    // ---- Skip intro / outro, remembered per title ----
    const SKIP_STORAGE_KEY = 'libretvSkipMarks';
    const MIN_CONTENT_AFTER_OUTRO = 30;

    function seriesKey(title) {
        return String(title || '').trim().toLowerCase().replace(/\s+/g, '');
    }

    function readSkipMarks(title, storage = window.localStorage) {
        const fallback = { enabled: true, intro: 0, outro: 0 };
        try {
            const all = JSON.parse(storage.getItem(SKIP_STORAGE_KEY) || '{}');
            const marks = all[seriesKey(title)];
            if (!marks) return fallback;
            return {
                enabled: marks.enabled !== false,
                intro: Math.max(0, Number(marks.intro) || 0),
                outro: Math.max(0, Number(marks.outro) || 0)
            };
        } catch {
            return fallback;
        }
    }

    function writeSkipMarks(title, marks, storage = window.localStorage) {
        const key = seriesKey(title);
        if (!key) return;
        try {
            const all = JSON.parse(storage.getItem(SKIP_STORAGE_KEY) || '{}');
            if (!marks || (!marks.intro && !marks.outro && marks.enabled !== false)) delete all[key];
            else all[key] = { enabled: marks.enabled !== false, intro: Math.round(marks.intro || 0), outro: Math.round(marks.outro || 0), savedAt: Date.now() };
            storage.setItem(SKIP_STORAGE_KEY, JSON.stringify(all));
        } catch {}
    }

    // The outro is stored as seconds before the end, because episode lengths differ.
    function effectiveEndTime(duration, marks) {
        if (!Number.isFinite(duration) || duration <= 0) return duration;
        if (!marks?.enabled || !(marks.outro > 0) || duration <= marks.outro + MIN_CONTENT_AFTER_OUTRO) return duration;
        return duration - marks.outro;
    }

    function skipAction({ time, duration, marks, introDone, outroDone }) {
        if (!marks?.enabled || !Number.isFinite(time)) return null;
        if (marks.intro > 0 && !introDone && time < marks.intro - 1 &&
            (!Number.isFinite(duration) || marks.intro < duration - MIN_CONTENT_AFTER_OUTRO)) {
            return 'intro';
        }
        const end = effectiveEndTime(duration, marks);
        if (marks.outro > 0 && !outroDone && Number.isFinite(end) && end < duration && time >= end) {
            return 'outro';
        }
        return null;
    }

    function formatMediaTime(seconds, { padMinutes = false, round = false } = {}) {
        const numeric = Number(seconds);
        if (!Number.isFinite(numeric) || numeric < 0) return padMinutes ? '00:00' : '0:00';
        const total = Math.max(0, round ? Math.round(numeric) : Math.floor(numeric));
        const hours = Math.floor(total / 3600);
        const minutes = Math.floor(total / 60) % 60;
        const remainder = String(total % 60).padStart(2, '0');
        const minuteText = (hours || padMinutes) ? String(minutes).padStart(2, '0') : String(minutes);
        return hours ? `${hours}:${minuteText}:${remainder}` : `${minuteText}:${remainder}`;
    }

    function formatClock(seconds) {
        return formatMediaTime(seconds, { round: true });
    }

    // ---- Next-episode preload: warm the HTTP cache with the playlist and first segment ----
    function preloadTargets(text, baseUrl) {
        const lines = String(text || '').split(/\r?\n/).map(line => line.trim());
        const baseOrigin = getBaseOrigin();
        const proxiedBase = parseProxyUrl(baseUrl);
        const rawProxyPrefix = typeof window !== 'undefined' && typeof window.SourceUtils?.resolveAppPath === 'function'
            ? window.SourceUtils.resolveAppPath('proxy/')
            : '/proxy/';
        const proxyPrefix = rawProxyPrefix.endsWith('/') ? rawProxyPrefix : `${rawProxyPrefix}/`;
        const resolve = uri => {
            try {
                const rawUri = String(uri || '').trim();
                if (!rawUri) return '';
                if (proxiedBase && !parseProxyUrl(rawUri) && !rawUri.startsWith(proxyPrefix) && !rawUri.startsWith('/proxy/') && !/^https?:\/\//i.test(rawUri)) {
                    const absoluteTarget = new URL(rawUri, proxiedBase.targetUrl).toString();
                    return `${proxyPrefix}${encodeURIComponent(absoluteTarget)}`;
                }
                const resolvedBase = new URL(baseUrl, baseOrigin);
                return new URL(rawUri, resolvedBase).toString();
            } catch {
                return '';
            }
        };
        for (let index = 0; index < lines.length; index++) {
            if (lines[index].startsWith('#EXT-X-STREAM-INF')) {
                // hls.js starts on the first listed level when it has no bandwidth estimate.
                const variant = lines.slice(index + 1).find(line => line && !line.startsWith('#'));
                const resolvedVariant = variant ? resolve(variant) : '';
                if (resolvedVariant) return { playlist: resolvedVariant, media: [] };
            }
        }
        const media = [];
        const map = lines.find(line => line.startsWith('#EXT-X-MAP'))?.match(/URI="([^"]+)"/)?.[1];
        const resolvedMap = map ? resolve(map) : '';
        if (resolvedMap) media.push(resolvedMap);
        const first = lines.find(line => line && !line.startsWith('#'));
        const resolvedFirst = first ? resolve(first) : '';
        if (resolvedFirst) media.push(resolvedFirst);
        return { playlist: null, media };
    }

    const MAX_PRELOAD_BYTES = 10 * 1024 * 1024;

    async function preloadEpisode(url, { signal, playlistsOnly = false, fetchImpl = fetch } = {}) {
        let playlistUrl = url;
        const warmed = [];
        if (!isM3u8Url(url)) return warmed;
        for (let depth = 0; depth < 3 && playlistUrl; depth++) {
            const credentials = fetchCredentialsFor(playlistUrl);
            const response = await fetchImpl(playlistUrl, { signal, mode: credentials === 'same-origin' ? 'same-origin' : 'cors', credentials });
            if (!response.ok) {
                await response.body?.cancel?.().catch(() => {});
                return warmed;
            }
            warmed.push(playlistUrl);
            const targets = preloadTargets(await response.text(), playlistUrl);
            playlistUrl = targets.playlist;
            if (!playlistUrl) {
                if (playlistsOnly) return warmed;
                for (const mediaUrl of targets.media) {
                    const mediaCreds = fetchCredentialsFor(mediaUrl);
                    const media = await fetchImpl(mediaUrl, { signal, mode: mediaCreds === 'same-origin' ? 'same-origin' : 'cors', credentials: mediaCreds });
                    if (!media.ok) {
                        await media.body?.cancel?.().catch(() => {});
                        continue;
                    }
                    const contentLength = Number(media.headers?.get?.('content-length') || 0);
                    if (contentLength > MAX_PRELOAD_BYTES) {
                        await media.body?.cancel?.().catch(() => {});
                        continue;
                    }
                    // Reading the body is what stores it in the HTTP cache; cap bytes to avoid huge buffers.
                    if (media.body?.getReader) {
                        const reader = media.body.getReader();
                        let total = 0;
                        try {
                            for (;;) {
                                const { done, value } = await reader.read();
                                if (done) break;
                                total += value?.byteLength || 0;
                                if (total > MAX_PRELOAD_BYTES) {
                                    await reader.cancel().catch(() => {});
                                    break;
                                }
                            }
                        } finally {
                            reader.releaseLock?.();
                        }
                        if (total <= MAX_PRELOAD_BYTES) warmed.push(mediaUrl);
                    } else {
                        const buf = await media.arrayBuffer();
                        if (buf.byteLength <= MAX_PRELOAD_BYTES) warmed.push(mediaUrl);
                    }
                }
            }
        }
        return warmed;
    }

    // ---- Keyboard shortcuts ----
    // Returns the action for a keydown, or null to let the browser handle it.
    function shortcutAction(event) {
        if (!event || event.ctrlKey || event.metaKey) return null;
        const key = event.key;
        if (event.altKey) {
            if (key === 'Enter') return { type: 'fullscreen' };
            if (key === 'ArrowLeft') return { type: 'episode', delta: -1 };
            if (key === 'ArrowRight') return { type: 'episode', delta: 1 };
            return null;
        }
        if (/^[0-9]$/.test(key)) return { type: 'seek-percent', value: Number(key) * 10 };
        switch (key.length === 1 ? key.toLowerCase() : key) {
            case ' ':
            case 'k': return { type: 'toggle' };
            case 'ArrowLeft': return { type: 'seek', delta: -5 };
            case 'ArrowRight': return { type: 'seek-forward-hold' };
            case 'j': return { type: 'seek', delta: -10 };
            case 'l': return { type: 'seek', delta: 10 };
            case 'ArrowUp': return { type: 'volume', delta: 0.1 };
            case 'ArrowDown': return { type: 'volume', delta: -0.1 };
            case 'm': return { type: 'mute' };
            case 'n': return { type: 'episode', delta: 1 };
            case 'p': return { type: 'episode', delta: -1 };
            case '[':
            case '<': return { type: 'rate', delta: -1 };
            case ']':
            case '>': return { type: 'rate', delta: 1 };
            case 'f': return { type: 'fullscreen' };
            case 'w': return { type: 'web-fullscreen' };
            case 'd': return { type: 'danmaku' };
            case '?': return { type: 'help' };
            case 'Escape': return { type: 'escape' };
            default: return null;
        }
    }

    function stepRate(current, delta) {
        const rates = PLAYBACK_RATES;
        const index = rates.indexOf(Number(current));
        const base = index >= 0 ? index : rates.indexOf(1);
        return rates[Math.max(0, Math.min(rates.length - 1, base + delta))];
    }

    const SHORTCUT_HELP = [
        ['空格 / K', '播放 / 暂停'],
        ['← / →', '快退 / 快进 5 秒'],
        ['按住 →', '3 倍速播放'],
        ['J / L', '快退 / 快进 10 秒'],
        ['↑ / ↓', '音量'],
        ['M', '静音'],
        ['N / P', '下一集 / 上一集'],
        ['[ / ]', '减速 / 加速'],
        ['0 – 9', '跳到 0% – 90%'],
        ['F / W', '全屏 / 网页全屏'],
        ['D', '弹幕开 / 关'],
        ['?', '显示 / 隐藏本帮助']
    ];

    function createShortcutHelp(host) {
        const panel = document.createElement('div');
        panel.className = 'player-shortcut-help';
        panel.hidden = true;
        panel.dataset.videoInteractive = 'true';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-label', '键盘快捷键');
        panel.innerHTML = `
            <div class="player-shortcut-help-head"><strong>键盘快捷键</strong>
                <button type="button" aria-label="关闭快捷键帮助">✕</button></div>
            <dl>${SHORTCUT_HELP.map(([keys, label]) => `<dt>${escapeHtml(keys)}</dt><dd>${escapeHtml(label)}</dd>`).join('')}</dl>`;
        host.appendChild(panel);
        let previousFocus = null;
        const open = () => {
            if (panel.hidden && typeof document !== 'undefined') {
                const active = document.activeElement;
                previousFocus = active && !panel.contains?.(active) && typeof active.focus === 'function' ? active : null;
            }
            panel.hidden = false;
            focusElement(panel.querySelector?.('button'));
        };
        const close = ({ restoreFocus = true } = {}) => {
            const wasOpen = !panel.hidden;
            panel.hidden = true;
            const target = previousFocus;
            previousFocus = null;
            if (restoreFocus && wasOpen && isFocusTargetVisible(target)) {
                focusElement(target);
            }
        };
        const onClick = event => {
            event.stopPropagation();
            if (event.target.closest('button')) close();
        };
        const onKeyDown = event => {
            if (panel.hidden) return;
            if (event.key === 'Escape' || event.key === '?') {
                event.preventDefault?.();
                event.stopPropagation();
                close();
                return;
            }
            if (!event.ctrlKey && !event.metaKey) {
                event.stopPropagation();
            }
        };
        panel.addEventListener('click', onClick);
        panel.addEventListener('keydown', onKeyDown);
        return {
            open,
            toggle() { if (panel.hidden) open(); else close(); },
            close,
            get isOpen() { return !panel.hidden; },
            destroy() {
                close({ restoreFocus: false });
                panel.removeEventListener('click', onClick);
                panel.removeEventListener('keydown', onKeyDown);
                panel.remove();
            }
        };
    }

    // A screen point in the player's own coordinates. In the rotated web fullscreen on iPhone the
    // player is turned 90° clockwise: its x axis runs down the screen and its y axis from right to left.
    function playerPoint(clientX, clientY, rect, rotated) {
        if (!rect) return { x: 0, y: 0, width: 0, height: 0 };
        if (rotated) return { x: clientY - rect.top, y: rect.right - clientX, width: rect.height, height: rect.width };
        return { x: clientX - rect.left, y: clientY - rect.top, width: rect.width, height: rect.height };
    }

    // Touch double-tap zones: left third rewinds, right third forwards, middle toggles play.
    function doubleTapZone(clientX, rect) {
        if (!rect || !(rect.width > 0)) return 'center';
        const ratio = (clientX - rect.left) / rect.width;
        if (ratio < 1 / 3) return 'back';
        if (ratio > 2 / 3) return 'forward';
        return 'center';
    }

    // Horizontal swipe seeking: a full-width swipe covers up to two minutes.
    function swipeSeekTarget(startTime, dx, width, duration) {
        if (!(width > 0) || !Number.isFinite(duration) || duration <= 0) return startTime;
        const span = Math.min(120, duration);
        return Math.max(0, Math.min(duration - 0.5, startTime + dx / width * span));
    }

    // Recovery plan for fatal hls.js errors after playback has started: retry the
    // network with backoff, recover media errors (swapping the audio codec when
    // one repeats quickly), then give up so the viewer can switch sources.
    function createPlaybackRecovery({ maxNetworkRetries = 4, maxMediaRecoveries = 3, repeatWindowMs = 3000, settleMs = 30000 } = {}) {
        let network = 0;
        let media = 0;
        let lastMediaAt = -Infinity;
        const recovery = {
            next(type, now = Date.now()) {
                if (type === 'networkError') {
                    if (network >= maxNetworkRetries) return { action: 'giveUp' };
                    return { action: 'startLoad', delay: 1000 * 2 ** network++ };
                }
                if (type === 'mediaError') {
                    if (media >= maxMediaRecoveries) return { action: 'giveUp' };
                    const quickRepeat = now - lastMediaAt < repeatWindowMs;
                    media++;
                    lastMediaAt = now;
                    return { action: quickRepeat ? 'swapAudioCodec' : 'recoverMedia', delay: 0 };
                }
                return { action: 'giveUp' };
            },
            // A segment loaded: the network is fine again; media errors are forgiven once playback settles.
            progress(now = Date.now()) {
                network = 0;
                if (recovery._notFoundRetries) recovery._notFoundRetries = 0;
                if (now - lastMediaAt > settleMs) media = 0;
            },
            reset() {
                network = 0;
                media = 0;
                lastMediaAt = -Infinity;
                if (recovery._notFoundRetries) recovery._notFoundRetries = 0;
            }
        };
        return recovery;
    }

    // Non-blocking notice shown when playback breaks off mid-episode.
    function createPlaybackNotice(host, { onRetry, onSwitch } = {}) {
        const notice = document.createElement('div');
        notice.className = 'player-interrupted-notice';
        notice.hidden = true;
        notice.dataset.videoInteractive = 'true';
        notice.setAttribute('role', 'status');
        notice.innerHTML = `<span data-notice-text></span>
            <button type="button" data-notice-action="retry">重试</button>
            <button type="button" data-notice-action="switch">切换资源</button>`;
        host.appendChild(notice);
        const onClick = event => {
            event.stopPropagation();
            const action = event.target.closest('[data-notice-action]')?.dataset.noticeAction;
            if (!action) return;
            notice.hidden = true;
            if (action === 'retry') onRetry?.();
            else onSwitch?.();
        };
        notice.addEventListener('click', onClick);
        return {
            show(text) {
                notice.querySelector('[data-notice-text]').textContent = text;
                notice.hidden = false;
            },
            hide() { notice.hidden = true; },
            get visible() { return !notice.hidden; },
            destroy() { notice.removeEventListener('click', onClick); notice.remove(); }
        };
    }

    // Playback lists are scoped to one browser tab and one source/video identity.
    const EPISODE_CONTEXT_KEY = 'libretvEpisodeContextV1';
    function writeEpisodeContext({ source, id, episodes, episodeNames = [] }) {
        if (!Array.isArray(episodes) || !episodes.length) return;
        try {
            sessionStorage.setItem(EPISODE_CONTEXT_KEY, JSON.stringify({
                source: String(source || ''),
                id: String(id || ''),
                episodes,
                episodeNames,
                savedAt: Date.now()
            }));
        } catch { /* storage unavailable or quota exceeded */ }
    }
    function readEpisodeContext({ source, id, url }) {
        try {
            const data = JSON.parse(sessionStorage.getItem(EPISODE_CONTEXT_KEY) || 'null');
            if (!data || data.source !== String(source || '') || data.id !== String(id || '') || !Array.isArray(data.episodes)) return null;
            if (url && !data.episodes.includes(url)) return null;
            return data;
        } catch { return null; }
    }

    function buildPlaybackError(type, title, message) {
        return {
            type,
            title,
            message,
            retryable: true,
            canSwitchSource: true,
            actionLabel: '一键切换资源'
        };
    }

    function classifyPlaybackError(error, context = {}) {
        const detail = String(error?.details || error?.detail || error?.message || error?.reason || '').toLowerCase();
        const type = String(error?.type || '').toLowerCase();
        const responseCode = error?.response?.code || error?.response?.status || error?.code || context.status;
        const url = String(error?.context?.url || context.url || '');

        if (responseCode === 403 || detail.includes('403')) {
            return buildPlaybackError('m3u8-403', '播放地址被拒绝', '当前源返回 403，通常是防盗链、地区限制或临时签名过期。');
        }
        if (responseCode === 404 || detail.includes('404')) {
            return buildPlaybackError('m3u8-404', '播放地址不存在', '当前源返回 404，资源可能已失效或剧集地址已变化。');
        }
        if (detail.includes('timeout') || detail.includes('aborted') || type.includes('timeout')) {
            return buildPlaybackError('timeout', '加载超时', '网络连接或源站响应过慢。');
        }
        if (url.includes('/proxy/') || detail.includes('proxy') || detail.includes('401') || detail.includes('502') || detail.includes('503')) {
            return buildPlaybackError('proxy', '代理请求失败', '代理鉴权、源站响应或部署函数可能异常。');
        }
        if (type.includes('network') || detail.includes('manifest') || detail.includes('frag')) {
            return buildPlaybackError('source', '视频源不可用', '当前源的 m3u8 或视频分片加载失败。');
        }
        if (type.includes('media') || detail.includes('buffer') || detail.includes('decode')) {
            return buildPlaybackError('browser', '浏览器暂不支持', '当前浏览器无法解码该视频或 HLS 数据异常。');
        }
        if (context.browserUnsupported) {
            return buildPlaybackError('browser', '浏览器暂不支持', '当前浏览器缺少 HLS 播放能力。');
        }
        return buildPlaybackError('unknown', '视频播放失败', '播放未能开始，可能是源失效、网络异常或格式不兼容。');
    }

    window.EpisodeContext = {
        read: readEpisodeContext,
        write: writeEpisodeContext
    };

    window.classifyPlaybackError = classifyPlaybackError;
    window.PlayerErrors = {
        classifyPlaybackError,
        classify: classifyPlaybackError
    };

    window.PlayerUrlUtils = {
        isM3u8Url,
        parseProxyUrl
    };

    window.PlayerEnhancements = {
        PLAYBACK_RATES,
        PLAYER_INTERACTIVE_EXCLUDED_SELECTOR,
        isM3u8Url,
        parseProxyUrl,
        episodeLabel,
        shouldMuteAfterPlayRejection,
        clampSeek,
        readStoredRate,
        storeRate,
        rateLabel,
        nextCardThreshold,
        createEpisodeDrawer,
        createEpisodeList,
        createNextEpisodeCard,
        seriesKey,
        readSkipMarks,
        writeSkipMarks,
        effectiveEndTime,
        skipAction,
        formatMediaTime,
        formatClock,
        preloadTargets,
        preloadEpisode,
        shortcutAction,
        stepRate,
        createShortcutHelp,
        doubleTapZone,
        playerPoint,
        swipeSeekTarget,
        createPlaybackRecovery,
        createPlaybackNotice
    };
})();
