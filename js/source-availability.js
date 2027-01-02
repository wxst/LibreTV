// Does any selected source actually have a playable copy of a Douban title?
// Used to hide recommendations that would end in "没有找到匹配资源". Results are
// cached (found: 3 days, not found: 6 hours) so a title is not searched again soon.
(() => {
    const CACHE_KEY = 'sourceAvailabilityV1';
    const CACHE_LIMIT = 600;
    const FOUND_TTL = 3 * 24 * 60 * 60 * 1000;
    const MISSING_TTL = 6 * 60 * 60 * 1000;
    const CONCURRENCY = 4;
    const MAX_SOURCES_PER_CHECK = 6;
    const SOURCE_TIMEOUT_MS = 6000;

    const normalize = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[\s·・:：,，.。!！?？'"“”‘’\-—_]+/g, '');
    const yearOf = value => Number(String(value || '').match(/(?:19|20)\d{2}/)?.[0] || 0);
    const pending = new Map();
    const queue = [];
    let running = 0;
    let cacheMemory = null;
    const makeController = () => (typeof AbortController === 'function' ? new AbortController() : null);
    let queueController = makeController();

    function selectedSources() {
        const ids = window.SourceUtils.getSelectedSourceIds(window.DEFAULT_SELECTED_APIS || []);
        const normalizedIds = Array.isArray(ids) ? ids : [];
        const filtered = typeof window.isYellowFilterEnabled === 'function'
            ? window.isYellowFilterEnabled()
            : (() => { try { return localStorage.getItem('yellowFilterEnabled') !== 'false'; } catch { return true; } })();
        return normalizedIds.filter(id => {
            const context = window.getApiSearchContext?.(id);
            const adult = window.API_SITES?.[id]?.adult || (id.startsWith('custom_') && window.getCustomApiInfo?.(id.slice(7))?.isAdult);
            return context && !(filtered && adult);
        });
    }

    function sourceSignature() {
        return [...new Set(selectedSources())].sort().join(',');
    }

    function cacheKey({ title, year, kind }) {
        return [normalize(title), yearOf(year) || '', kind || '', sourceSignature()].join('|');
    }

    function readCache() {
        if (!cacheMemory) {
            const loaded = window.SourceUtils.readJson(CACHE_KEY, {});
            cacheMemory = loaded && typeof loaded === 'object' ? loaded : {};
        }
        return cacheMemory;
    }

    const flusher = window.SourceUtils.createStorageFlusher(() => {
        if (!cacheMemory) return;
        window.SourceUtils.writeJson(CACHE_KEY, cacheMemory);
    }, { onPageHide: () => clearQueue() });

    const flush = () => flusher.flush();
    const scheduleFlush = () => flusher.schedule();

    function invalidateCustomSources(targetId = '') {
        clearQueue();
        const cache = readCache();
        const matcher = targetId
            ? sig => sig.split(',').includes(targetId)
            : sig => /(?:^|,)custom_\d+(?:,|$)/.test(sig);
        let changed = false;
        for (const key of Object.keys(cache)) {
            const sep = key.lastIndexOf('|');
            const signature = sep >= 0 ? key.slice(sep + 1) : '';
            if (matcher(signature)) {
                delete cache[key];
                changed = true;
            }
        }
        if (changed) {
            flusher.markDirty();
            flush();
        }
        return changed;
    }

    function cached(key, now = Date.now()) {
        const entry = readCache()[key];
        if (!entry) return undefined;
        return now - entry.at < (entry.ok ? FOUND_TTL : MISSING_TTL) ? entry.ok : undefined;
    }

    function remember(key, ok, cover = '') {
        const cache = readCache();
        delete cache[key];
        cache[key] = cover ? { ok, at: Date.now(), cover } : { ok, at: Date.now() };
        const keys = Object.keys(cache);
        for (const old of keys.slice(0, Math.max(0, keys.length - CACHE_LIMIT))) delete cache[old];
        scheduleFlush();
    }

    // Playable episodes in the best line: some sources put web-page links in the first line and m3u8 in another.
    function episodeCount(item) {
        return Math.max(0, ...String(item?.vod_play_url || '').split('$$$')
            .map(group => group.split('#').filter(entry => window.SourceUtils.hasPlayableMediaUrl(entry)).length));
    }

    // Same title (ignoring spacing and punctuation), release year within one year when both are known,
    // a compatible kind (a film is not a 60-episode short drama of the same name), and at least one
    // direct video URL.
    function isPlayableMatch(item, request) {
        if (normalize(item?.vod_name) !== normalize(request.title)) return false;
        const wanted = yearOf(request.year);
        const found = yearOf(item?.vod_year);
        if (wanted && found && Math.abs(wanted - found) > 1) return false;
        const type = String(item?.type_name || '');
        if (/解说|预告|花絮/.test(type) && !/解说|预告|花絮/.test(request.title)) return false;
        const episodes = episodeCount(item);
        if (!episodes) return false;
        // "剧情片"/"喜剧片" are films; "国产剧"/"短剧" are series.
        const seriesType = /剧/.test(type) && !/片/.test(type);
        const filmType = /片|电影/.test(type) && !/动画|动漫|纪录|记录/.test(type);
        if (request.kind === 'movie' && (seriesType || episodes > 3)) return false;
        if (request.kind === 'tv' && filmType) return false;
        return true;
    }

    function rankedSources() {
        const ids = selectedSources();
        if (typeof window.SourceAutopilot?.rank === 'function') {
            try {
                const ranked = window.SourceAutopilot.rank(ids);
                if (Array.isArray(ranked) && ranked.length) return ranked;
            } catch { /* fall back to selected order */ }
        }
        return ids;
    }

    function resolveSignal(request, options) {
        return request?.signal || request?.controller?.signal || options?.signal || options?.controller?.signal || null;
    }

    function fetchWithSignalAndTimeout(url, jobSignal) {
        const linked = window.SourceUtils.linkSignals([jobSignal], SOURCE_TIMEOUT_MS);
        const requestPromise = Promise.resolve().then(() => (
            window.fetchVodApiJson(url, undefined, linked.signal)
        ));
        if (!linked.signal && typeof setTimeout !== 'function') {
            return requestPromise.finally(() => linked.dispose());
        }
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (fn, value) => {
                if (settled) return;
                settled = true;
                linked.dispose();
                fn(value);
            };
            const onAbort = () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                finish(reject, err);
            };
            if (linked.aborted) {
                onAbort();
                return;
            }
            linked.signal?.addEventListener?.('abort', onAbort, { once: true });
            requestPromise.then(
                data => finish(resolve, data),
                error => finish(reject, error)
            );
        });
    }

    function unsubscribe(entry, sub, value = null) {
        if (sub.settled) return;
        sub.settled = true;
        if (sub.signal && sub.onAbort) {
            sub.signal.removeEventListener?.('abort', sub.onAbort);
        }
        entry.subscribers.delete(sub);
        sub.resolve(value);
        if (!entry.settled && entry.subscribers.size === 0) {
            entry.cancel?.();
        }
    }

    function pruneUnwanted(entry) {
        for (const sub of [...entry.subscribers]) {
            if (sub.isWanted && !sub.isWanted()) {
                unsubscribe(entry, sub, null);
            }
        }
        return entry.subscribers.size > 0;
    }

    function clearQueue() {
        const prev = queueController;
        queueController = makeController();
        prev?.abort();
        const dropped = queue.splice(0, queue.length);
        for (const item of dropped) {
            item.cancel?.();
        }
        for (const entry of [...pending.values()]) {
            entry.cancel?.();
        }
        pending.clear();
    }

    function isAuthBlocked() {
        if (typeof window.isAuthReadyForApp === 'function') {
            return !window.isAuthReadyForApp();
        }
        return Boolean(
            window.isPasswordRequired?.()
            || (window.isPasswordProtected?.() && !window.isPasswordVerified?.())
        );
    }

    function buildAvailabilityVodUrl(baseUrl, title) {
        const query = API_CONFIG.search.path + encodeURIComponent(title);
        if (typeof window.SourceUtils?.buildVodApiUrl === 'function') {
            return window.SourceUtils.buildVodApiUrl(baseUrl, query);
        }
        const entries = String(query).replace(/^[?&]+/, '').split('&').filter(Boolean).map(part => {
            const eq = part.indexOf('=');
            const dec = v => { try { return decodeURIComponent(v.replace(/\+/g, ' ')); } catch { return v; } };
            return [dec(eq >= 0 ? part.slice(0, eq) : part), dec(eq >= 0 ? part.slice(eq + 1) : '')];
        });
        if (typeof URL === 'function') {
            try {
                const parsed = new URL(String(baseUrl || '').trim());
                for (const [key, value] of entries) parsed.searchParams.set(key, value);
                return parsed.toString();
            } catch { /* fall through */ }
        }
        return baseUrl + query;
    }

    // { ok: true|false|null, cover }: the cover of the playable copy stands in when Douban has no poster yet.
    async function searchSources(request, jobSignal, hasWanted) {
        let reached = 0;
        const targets = rankedSources().slice(0, MAX_SOURCES_PER_CHECK);
        for (const id of targets) {
            if (jobSignal?.aborted || isAuthBlocked() || (hasWanted && !hasWanted())) {
                if (isAuthBlocked()) clearQueue();
                return { ok: null, cover: '' };
            }
            const context = window.getApiSearchContext(id);
            if (!context) continue;
            try {
                const data = await fetchWithSignalAndTimeout(
                    buildAvailabilityVodUrl(context.apiBaseUrl, request.title),
                    jobSignal
                );
                if (data === null && isAuthBlocked()) {
                    clearQueue();
                    return { ok: null, cover: '' };
                }
                if (jobSignal?.aborted) return { ok: null, cover: '' };
                if (data) reached++;
                const match = (Array.isArray(data?.list) ? data.list : []).find(item => isPlayableMatch(item, request));
                if (match) return { ok: true, cover: (window.normalizeImageUrl ? window.normalizeImageUrl(match.vod_pic, context.apiBaseUrl) : match.vod_pic) || '' };
            } catch {
                if (isAuthBlocked()) {
                    clearQueue();
                    return { ok: null, cover: '' };
                }
                if (jobSignal?.aborted) return { ok: null, cover: '' };
                /* this source is down or timed out; try the next one */
            }
        }
        // No source answered at all: unknown, keep the title visible.
        return { ok: reached ? false : null, cover: '' };
    }

    function pump() {
        while (running < CONCURRENCY && queue.length) {
            const job = queue.shift();
            running++;
            job.run().finally(() => { running--; pump(); });
        }
    }

    // Resolves true (playable somewhere), false (no selected source has it) or null (could not tell).
    // request: { title, year, kind, isWanted?: () => boolean, signal?: AbortSignal, controller?: AbortController }
    function check(request, options) {
        if (!request?.title || isAuthBlocked()) return Promise.resolve(null);
        const externalSignal = resolveSignal(request, options);
        if (externalSignal?.aborted) return Promise.resolve(null);
        const key = cacheKey(request);
        const known = cached(key);
        if (known !== undefined) return Promise.resolve(known);
        let entry = pending.get(key);
        if (!entry) {
            const batchSignal = queueController?.signal;
            const entryController = makeController();
            const jobLink = window.SourceUtils.linkSignals([batchSignal, entryController?.signal]);
            entry = {
                key,
                controller: entryController,
                jobLink,
                subscribers: new Set(),
                settled: false,
                job: null,
                cancel: null
            };
            const finishAll = value => {
                if (entry.settled) return;
                entry.settled = true;
                entry.jobLink.dispose();
                if (pending.get(key) === entry) pending.delete(key);
                const idx = queue.indexOf(entry.job);
                if (idx >= 0) queue.splice(idx, 1);
                for (const sub of [...entry.subscribers]) {
                    sub.settled = true;
                    if (sub.signal && sub.onAbort) {
                        sub.signal.removeEventListener?.('abort', sub.onAbort);
                    }
                    entry.subscribers.delete(sub);
                    sub.resolve(value);
                }
            };
            entry.cancel = () => {
                if (entry.settled) return;
                entry.controller?.abort();
                finishAll(null);
            };
            entry.job = {
                cancel: entry.cancel,
                run: async () => {
                    // All cards asking may be gone already (tag switched / aborted): skip without searching.
                    if (entry.settled || entry.jobLink.aborted || !pruneUnwanted(entry)) {
                        entry.cancel();
                        return;
                    }
                    const { ok, cover } = await searchSources(request, entry.jobLink.signal, () => pruneUnwanted(entry))
                        .catch(() => ({ ok: null, cover: '' }));
                    if (entry.settled || entry.jobLink.aborted) {
                        finishAll(null);
                        return;
                    }
                    if (ok !== null) remember(key, ok, cover);
                    finishAll(ok);
                }
            };
            pending.set(key, entry);
            queue.push(entry.job);
            // Start on the next tick: callers often ask before attaching the card to the page.
            setTimeout(pump, 0);
        }
        return new Promise(resolve => {
            const sub = {
                isWanted: typeof request.isWanted === 'function' ? request.isWanted : null,
                signal: externalSignal,
                settled: false,
                onAbort: null,
                resolve
            };
            entry.subscribers.add(sub);
            if (externalSignal && typeof externalSignal.addEventListener === 'function') {
                sub.onAbort = () => unsubscribe(entry, sub, null);
                externalSignal.addEventListener('abort', sub.onAbort, { once: true });
            }
        });
    }

    // Cover of the playable copy found by check(), if any.
    function coverOf(request) {
        return readCache()[cacheKey(request)]?.cover || '';
    }

    window.SourceAvailability = { check, coverOf, isPlayableMatch, cacheKey, flush, clearQueue, invalidateCustomSources };
})();
