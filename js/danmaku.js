// 弹幕：按片名在 360 影视找到同一部作品在腾讯视频 / 爱奇艺 / 芒果 TV 的对应集，取那一集的公开弹幕。
// Comments are fetched from the platforms' public, unauthenticated endpoints: Tencent and iQiyi
// directly (they allow cross-origin reads), Mango TV through the site's proxy. Youku and
// Bilibili are not used: Youku needs signed requests and 360 rarely lists Bilibili.
(() => {
    const SEARCH_URL = 'https://api.so.360kan.com/index?force_v=1&from=&pageno=1&v_ap=1&tab=all&kw=';
    const SITE_NAMES = { qq: '腾讯视频', qiyi: '爱奇艺', imgo: '芒果TV' };
    const SITE_ORDER = ['qq', 'qiyi', 'imgo'];
    const CATEGORY = { 1: 'movie', 2: 'tv', 3: 'variety', 4: 'anime' };
    const CONCURRENCY = 8;
    const MGTV_CONCURRENCY = 3;
    const MGTV_EPISODE_PAGE_SIZE = 50;
    const MGTV_MAX_EPISODE_PAGES = 4;
    const MGTV_WINDOW_BEFORE_MINUTES = 2;
    const MGTV_WINDOW_MINUTES = 12;
    const MGTV_LAZY_STEP_MINUTES = 6;
    const QIYI_STEP_SECONDS = 300;
    const QIYI_WINDOW_CHUNKS = 3;
    const QIYI_LAZY_CHUNKS = 2;
    const LAZY_PREFETCH_SECONDS = 120;
    const LAZY_RETRY_MAX = 3;
    const LAZY_RETRY_BACKOFF_MS = 15000;
    const MGTV_LIST_CACHE_LIMIT = 20;
    const SEARCH_CACHE_LIMIT = 50;
    const MAX_TEXT = 40;
    const ENOUGH = 100; // comments that make a platform worth stopping at

    function setBounded(map, key, value, limit) {
        map.delete(key);
        map.set(key, value);
        while (map.size > limit) {
            map.delete(map.keys().next().value);
        }
    }

    const normalize = value => String(value || '').normalize('NFKC').toLowerCase()
        .replace(/<[^>]+>/g, '').replace(/[\s·・:：,，.。!！?？'"“”‘’《》「」【】()（）\-—_]+/g, '');
    const yearOf = value => Number(String(value || '').match(/(?:19|20)\d{2}/)?.[0] || 0);

    // The 360 row for this title: same normalized title (or one containing the other with the same
    // year), a compatible category, and the release year within one year when both are known.
    function pickRow(rows, { title, year, kind }) {
        const want = normalize(title);
        const wantYear = yearOf(year);
        let best = null;
        for (const row of Array.isArray(rows) ? rows : []) {
            const name = normalize(row?.titleTxt || row?.title);
            if (!name || !want) continue;
            const category = CATEGORY[row.cat_id] || '';
            if (kind === 'movie' && !['movie', 'anime'].includes(category)) continue;
            if (kind === 'tv' && category === 'movie') continue;
            const rowYear = yearOf(row.year);
            const yearOk = !wantYear || !rowYear || Math.abs(wantYear - rowYear) <= 1;
            let score = 0;
            if (name === want && yearOk) score = 3;
            else if ((name.includes(want) || want.includes(name)) && wantYear && rowYear && Math.abs(wantYear - rowYear) <= 1 && Math.min(name.length, want.length) >= 2) score = 2;
            if (!score) continue;
            if (sourceFor(row, 0)) score += 0.5;
            if (!best || score > best.score) best = { row, score };
        }
        return best?.row || null;
    }

    // Play pages on supported platforms for the given episode (0-based), best first. Series list one
    // platform per episode; films may be on several, tried in turn until one has comments.
    function sourcesFor(row, index) {
        const series = Array.isArray(row?.seriesPlaylinks) ? row.seriesPlaylinks : [];
        if (series.length) {
            const item = series[index];
            const parsed = parseSourceUrl(typeof item === 'string' ? item : item?.url);
            return parsed ? [parsed] : [];
        }
        if (index > 0) return [];
        const links = row?.playlinks || {};
        return SITE_ORDER.map(site => links[site] && parseSourceUrl(links[site])).filter(Boolean);
    }

    const sourceFor = (row, index) => sourcesFor(row, index)[0] || null;

    function parseSourceUrl(url) {
        const text = String(url || '');
        let match = text.match(/v\.qq\.com\/x\/(?:cover\/[^/?#]+|page)\/([a-z0-9]+)\.html/i);
        if (match) return { site: 'qq', vid: match[1] };
        match = text.match(/iqiyi\.com\/v_([a-z0-9]+)\.html/i);
        if (match) return { site: 'qiyi', id: match[1] };
        match = text.match(/mgtv\.com\/b\/(\d+)\/(\d+)\.html/i);
        if (match) return { site: 'imgo', cid: match[1], vid: match[2] };
        return null;
    }

    // ---- 综艺：按集名对应到平台上的那一期 ----
    // 360 给综艺的是每期的列表（第 3 期上、加更版、抢鲜版……），资源站的集名又各写各的：
    // 「第20261029期上」「20261029第3期上」「20261029上」「第3期上」「20261022-01」。
    // 从集名里认出播出日期、第几期、上 / 下、版本（正片 / 加更 / 抢鲜 / 沉浸 / 花絮），再找最符合的一期。
    const EPISODE_KINDS = [['immersive', /沉浸/], ['plus', /加更|plus/i], ['preview', /抢鲜|抢先|先导/], ['extra', /纯享|彩蛋|花絮|特辑|看点|直拍|精华|预告/]];

    function episodeFeatures(text) {
        const raw = String(text || '').normalize('NFKC');
        const date = raw.match(/(20\d{2})[-./年]?([01]\d)[-./月]?([0-3]\d)/);
        const issue = raw.replace(/20\d{2}[-./年]?[01]\d[-./月]?[0-3]\d/g, ' ').match(/第\s*(\d{1,3})\s*[期集]|EP\s*0*(\d{1,3})/i);
        const part = raw.match(/(?:期|版|\d|[)）])\s*[（(]?([上中下])(?=[)）]|\s|[:：]|$)/);
        const seq = raw.match(/20\d{6}\s*[-_]\s*0*(\d{1,2})(?!\d)/);
        const kind = (EPISODE_KINDS.find(([, pattern]) => pattern.test(raw)) || ['main'])[0];
        return {
            date: date ? date[1] + date[2] + date[3] : '',
            issue: issue ? Number(issue[1] || issue[2]) : 0,
            part: part ? part[1] : '',
            seq: seq ? Number(seq[1]) : 0,
            kind
        };
    }

    const dayNumber = date => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8))) / 86400000;

    // candidates: [{ features, order, seconds?, ... }]；返回最符合的一项，信息不够或对不上时返回 null。
    // duration（秒）用来在同一天的几期里挑时长最接近的。
    function matchEpisode(name, candidates, duration = 0) {
        const want = episodeFeatures(name);
        if (!want.date && !want.issue && !want.part) return null;
        let best = [];
        let bestScore = 0;
        for (const candidate of candidates) {
            const got = candidate.features;
            if (got.kind !== want.kind) continue;
            let score = 1;
            if (want.issue && got.issue) {
                if (want.issue !== got.issue) continue;
                score += 4;
            }
            if (want.date && got.date) {
                const gap = Math.abs(dayNumber(want.date) - dayNumber(got.date));
                if (gap > 1) continue;
                score += gap === 0 ? 3 : 1;
            }
            if (want.part && got.part) {
                if (want.part !== got.part) continue;
                score += 2;
            } else if (want.part !== got.part) {
                score -= 1;
            }
            if (score > bestScore) { bestScore = score; best = [candidate]; }
            else if (score === bestScore) best.push(candidate);
        }
        if (!best.length) return null;
        best.sort((a, b) => a.order - b.order);
        if (best.length === 1) return best[0];
        // 同一天有几期（「20261022-01」「20261022-02」）：按播出顺序取第几个
        if (want.seq) return best[want.seq - 1] || null;
        // 资源站标了上 / 下、平台上是第 1 期 / 第 2 期：上取第一个，下取最后一个
        if (want.part && best.every(candidate => !candidate.features.part)) {
            return want.part === '上' ? best[0] : want.part === '下' ? best[best.length - 1] : best[1] || null;
        }
        // 还分不出来：挑时长最接近的
        if (duration > 0 && best.every(candidate => candidate.seconds > 0)) {
            return best.reduce((a, b) => (Math.abs(b.seconds - duration) < Math.abs(a.seconds - duration) ? b : a));
        }
        return want.issue || want.part ? best[0] : null;
    }

    function parseDurationSeconds(value) {
        const parts = String(value || '').trim().split(':').map(Number);
        if (!parts.length || parts.some(part => !Number.isFinite(part) || part < 0)) return 0;
        if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
        if (parts.length === 2) return parts[0] * 60 + parts[1];
        return parts.length === 1 ? parts[0] : 0;
    }

    // 芒果：从任意一期的视频 ID 拿到整档节目的分期（标题里有第几期）和每月节目单（有播出日期）
    const mgtvLists = new Map();
    async function mgtvEpisodes(cid, vid, signal, options = {}) {
        const includeDates = options.includeDates !== false;
        const fullKey = `${cid}`;
        const simpleKey = `${cid}:simple`;
        if (mgtvLists.has(fullKey)) {
            const cached = mgtvLists.get(fullKey);
            setBounded(mgtvLists, fullKey, cached, MGTV_LIST_CACHE_LIMIT);
            return cached;
        }
        if (!includeDates && mgtvLists.has(simpleKey)) {
            const cached = mgtvLists.get(simpleKey);
            setBounded(mgtvLists, simpleKey, cached, MGTV_LIST_CACHE_LIMIT);
            return cached;
        }
        const headers = API_CONFIG.search.headers;
        const maxPages = Math.max(1, Number(options.maxPages) || MGTV_MAX_EPISODE_PAGES);
        const items = [];
        const seenIds = new Set();
        let allPagesLoaded = true;
        for (let page = 1; page <= maxPages; page++) {
            const list = await window.fetchVodApiJson(
                `https://pcweb.api.mgtv.com/episode/list?video_id=${vid}&page=${page}&size=${MGTV_EPISODE_PAGE_SIZE}`,
                headers,
                signal
            ).catch(() => null);
            if (signal?.aborted) return [];
            if (!list) {
                if (page === 1) return [];
                allPagesLoaded = false;
                break;
            }
            const pageItems = Array.isArray(list?.data?.list) ? list.data.list : [];
            if (!pageItems.length) break;
            let added = 0;
            for (const entry of pageItems) {
                const entryId = entry?.video_id !== undefined && entry?.video_id !== null ? String(entry.video_id) : '';
                if (entryId && seenIds.has(entryId)) continue;
                if (entryId) seenIds.add(entryId);
                items.push(entry);
                added++;
            }
            const totalPage = Number(list?.data?.total_page || list?.data?.totalPage || 0);
            if ((totalPage > 0 && page >= totalPage) || pageItems.length < MGTV_EPISODE_PAGE_SIZE || added === 0) break;
        }
        const dates = new Map();
        let allMonthsLoaded = true;
        if (includeDates) {
            const monthsResponse = await window.fetchVodApiJson(`https://pcweb.api.mgtv.com/variety/showlist?collection_id=${cid}&month=&page=1`, headers, signal).catch(() => null);
            if (signal?.aborted) return [];
            const months = monthsResponse?.data;
            const monthIds = (months?.tab_m || []).map(item => item.m).filter(Boolean).slice(0, 12);
            const monthPages = await pool(monthIds.map(month => () => window.fetchVodApiJson(
                `https://pcweb.api.mgtv.com/variety/showlist?collection_id=${cid}&month=${month}&page=1`, headers, signal).then(r => (r ? (r.data ?? {}) : null)).catch(() => null)), MGTV_CONCURRENCY, signal);
            if (signal?.aborted) return [];
            allMonthsLoaded = Boolean(monthsResponse) && monthPages.every(page => page !== null);
            const pages = [months, ...monthPages];
            for (const page of pages) for (const item of page?.list || []) {
                if (/^\d{4}-\d{2}-\d{2}$/.test(item.t2 || '')) dates.set(String(item.video_id), item.t2.replace(/-/g, ''));
            }
        }
        const showTitle = (text, title) => String(text || '').replace(title || '', '').split(/[:：]/)[0];
        const episodes = items.map((item, order) => {
            const short = String(item.t2 || item.t1 || '').split(/[:：]/)[0];
            const long = showTitle(item.t3, item.clipName || '').replace(/^\s*\S*?\s/, '');
            const features = episodeFeatures(`${short} ${long}`);
            const date = dates.get(String(item.video_id));
            if (date) features.date = date;
            return { features, order, vid: String(item.video_id), name: short, seconds: parseDurationSeconds(item.time), intact: String(item.isIntact) === '1' };
        });
        if (episodes.length && !signal?.aborted && allPagesLoaded && allMonthsLoaded) {
            setBounded(mgtvLists, includeDates ? fullKey : simpleKey, episodes, MGTV_LIST_CACHE_LIMIT);
        }
        return episodes;
    }

    // 综艺的来源：每个平台按集名找到那一期
    async function varietySources(row, episodeName, signal, duration = 0) {
        const sources = [];
        for (const site of SITE_ORDER) {
            const entries = row?.playlinks?.[site];
            if (!Array.isArray(entries) || !entries.length) continue;
            if (site === 'imgo') {
                const first = parseSourceUrl(entries[0]?.url);
                if (!first) continue;
                const episodes = (await mgtvEpisodes(first.cid, first.vid, signal).catch(() => [])).filter(item => item.intact);
                const found = matchEpisode(episodeName, episodes, duration);
                if (found) sources.push({ site, cid: first.cid, vid: found.vid, seconds: found.seconds });
                continue;
            }
            const candidates = entries.map((entry, order) => {
                const features = episodeFeatures(`${entry.name || ''} ${entry.title || ''}`);
                if (!features.date && /^20\d{6}$/.test(String(entry.period_alias || ''))) features.date = String(entry.period_alias);
                return { features, order: -Number(entry.playlink_num || order), entry };
            });
            const found = matchEpisode(episodeName, candidates);
            const parsed = found && parseSourceUrl(found.entry.url);
            if (parsed) sources.push(parsed);
        }
        return sources;
    }

    // 平台表情代码（腾讯 [狗头]、[打卡-打][打卡-卡]，爱奇艺、芒果类似）在网页里没有对应图片，
    // 换成意思相近的 Unicode 表情；认不出的代码去掉，不再以方括号文字显示。
    const EMOTES = {
        '狗头': '🐶', '吃瓜': '🍉', '彩': '🎉', '撒花': '🌸', '叉手礼': '🙏', '一起冲': '🚀', '打call了': '📣', '打call': '📣',
        '666啊': '👍', '666': '👍', '赞': '👍', '点赞': '👍', '鼓掌': '👏', '加油': '💪', '奋斗': '💪', '打卡': '✅', '签到': '✅',
        '准时': '⏰', '上头': '🤯', '加更': '➕', '富翁': '💰', '金币': '🪙', '红包': '🧧', '皇冠': '👑', '放大镜': '🔍',
        '亲': '😘', '亲亲': '😘', '爱心': '❤️', '比心': '🫶', '心': '❤️', '心碎': '💔', '破防': '💔', '意难平': '😣',
        '泪奔': '😭', '大哭': '😭', '哭': '😭', '流泪': '😢', '委屈': '🥺', '可怜': '🥺', '憨笑': '😄', '微笑': '🙂',
        '偷笑': '🤭', '大笑': '😆', '笑哭': '😂', '笑死我了': '🤣', '哈哈': '😆', '坏笑': '😏', '害羞': '😊', '色': '😍',
        '发呆': '😶', '呆住': '😳', '惊讶': '😲', '吃惊': '😲', '握草': '😱', '震惊': '😱', '我裂开了': '💥', '裂开': '💥',
        '擦汗': '😅', '汗': '😅', '尴尬': '😅', '没眼看': '🙈', '捂脸': '🤦', '你有事吗': '🤨', '我不理解': '🤔', '疑问': '❓',
        '思考': '🤔', '无语': '😑', '白眼': '🙄', '生气': '😠', '发怒': '😡', '怒': '😡', '酷': '😎', '墨镜': '😎', '睡': '😴',
        '晕': '😵', '吐': '🤮', '啊啊啊': '😫', '蹲': '👀', '围观': '👀', '喏': '👉', '准奏': '📜', '某': '🤫', '嘘': '🤫',
        '好的': '👌', 'OK': '👌', '胜利': '✌️', '握手': '🤝', '抱抱': '🤗', '火': '🔥', '牛': '🐮', '强': '💪', '玫瑰': '🌹',
        '6周年': '🎂', '生日快乐': '🎂', '马年大吉': '🐴🧧', '新年快乐': '🧧', '过年好': '🧧', '福': '🧧', '哟哟哟': '😜'
    };
    const EMOTE_HINTS = [
        [/笑/, '😂'], [/哭|泪/, '😭'], [/赞|棒|666/, '👍'], [/爱|心/, '❤️'], [/怒|气/, '😠'], [/惊|吓/, '😲'], [/晕/, '😵'],
        [/汗/, '😅'], [/酷/, '😎'], [/吃|饿/, '😋'], [/睡|困/, '😴'], [/花/, '🌸'], [/火|燃/, '🔥'], [/钱|金|币|富/, '💰'],
        [/狗/, '🐶'], [/猫/, '🐱'], [/马/, '🐴'], [/牛/, '🐮'], [/年|春|福/, '🧧'], [/冲|飞/, '🚀'], [/打卡|签到/, '✅']
    ];
    const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

    function decodeEntities(text) {
        return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
            if (code[0] === '#') {
                const point = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
                try { return Number.isFinite(point) && point > 0 ? String.fromCodePoint(point) : match; } catch { return match; }
            }
            return NAMED_ENTITIES[code.toLowerCase()] ?? match;
        });
    }

    function emoteFor(code) {
        let name = code.trim().replace(/N$/, '');
        // [打卡-打][打卡-卡]：一个表情拆成两个代码，只在第一个出现时显示
        const dash = name.indexOf('-');
        if (dash > 0) {
            const base = name.slice(0, dash);
            const part = name.slice(dash + 1);
            if (part && base.indexOf(part) > 0) return '';
            name = base;
        }
        if (EMOTES[name]) return EMOTES[name];
        for (const [pattern, emoji] of EMOTE_HINTS) if (pattern.test(name)) return emoji;
        return '';
    }

    function cleanText(text) {
        return decodeEntities(text)
            .replace(/\[\/?em\]/gi, '')
            // 只处理平台表情（含中文或在表里的代码）；[0]、[ok] 这类普通方括号原样保留
            .replace(/\[([^\[\]\s]{1,12})\]/g, (match, code) => (/[\u4e00-\u9fff]/.test(code) || EMOTES[code] ? emoteFor(code) : match))
            .replace(/\s+/g, ' ')
            .trim();
    }

    // Busy scenes carry dozens of comments a second: keep the most liked ones, at most `perSecond`
    // in each second, drop very long ones and repeats of the same text close together.
    // Incremental cache metadata for chunked streams returned by load()/onPartial so each
    // non-overlapping segment is cleaned, bucketed, and thinned once instead of O(N^2) re-runs.
    const incrementalRawMeta = new WeakMap();

    function bucketChunk(comments) {
        const buckets = new Map();
        for (const item of comments || []) {
            const text = cleanText(item.text);
            if (!text || text.length > MAX_TEXT || !Number.isFinite(item.time) || item.time < 0) continue;
            const second = Math.floor(item.time);
            if (!buckets.has(second)) buckets.set(second, []);
            buckets.get(second).push({ text, time: item.time, color: item.color, likes: item.likes || 0, norm: normalize(text) });
        }
        for (const list of buckets.values()) {
            list.sort((a, b) => b.likes - a.likes);
        }
        return buckets;
    }

    function pickSecond(list, perSecond, second, recent) {
        const picked = [];
        for (const item of list) {
            if (picked.length >= perSecond) break;
            if (recent.has(item.norm) && second - recent.get(item.norm) < 10) continue;
            recent.set(item.norm, second);
            picked.push({ text: item.text, time: item.time, color: item.color, mode: 0, _norm: item.norm });
        }
        return picked;
    }

    function stripNorm(items) {
        return items.map(({ text, time, color: c, mode }) => ({ text, time, color: c, mode }));
    }

    function thinUncached(comments, perSecond) {
        const buckets = bucketChunk(comments);
        const recent = new Map();
        const result = [];
        for (const second of [...buckets.keys()].sort((a, b) => a - b)) {
            for (const item of pickSecond(buckets.get(second), perSecond, second, recent)) {
                result.push({ text: item.text, time: item.time, color: item.color, mode: 0 });
            }
        }
        return result;
    }

    function samePicked(a, b) {
        if (a === b) return true;
        if (!a || !b || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
            if (a[i].text !== b[i].text || a[i].time !== b[i].time || a[i].color !== b[i].color) return false;
        }
        return true;
    }

    function mergeChunkIntoState(state, chunk, perSecond) {
        const chunkBuckets = bucketChunk(chunk);
        if (!chunkBuckets.size) return;
        const chunkSeconds = [...chunkBuckets.keys()].sort((a, b) => a - b);
        const chunkMin = chunkSeconds[0];
        const chunkMax = chunkSeconds[chunkSeconds.length - 1];
        const prevMax = state.sortedSeconds.length ? state.sortedSeconds[state.sortedSeconds.length - 1] : -Infinity;
        let overlaps = false;
        for (const second of chunkSeconds) {
            if (state.buckets.has(second)) {
                overlaps = true;
                const mergedList = state.buckets.get(second).concat(chunkBuckets.get(second));
                mergedList.sort((a, b) => b.likes - a.likes);
                state.buckets.set(second, mergedList);
            } else {
                state.buckets.set(second, chunkBuckets.get(second));
            }
        }

        // Fast path: non-overlapping segment strictly after all previously processed seconds.
        if (!overlaps && chunkMin > prevMax) {
            const recent = new Map();
            for (let s = Math.max(0, chunkMin - 9); s < chunkMin; s++) {
                const prevPicked = state.pickedBySecond.get(s);
                if (!prevPicked) continue;
                for (const item of prevPicked) recent.set(item._norm, s);
            }
            for (const second of chunkSeconds) {
                const picked = pickSecond(state.buckets.get(second), perSecond, second, recent);
                state.pickedBySecond.set(second, picked);
                state.sortedSeconds.push(second);
                for (const item of stripNorm(picked)) state.merged.push(item);
            }
            return;
        }

        // Out-of-order or overlapping segment: keep sortedSeconds in order and re-evaluate only
        // the affected window using already-cleaned, already-sorted per-second buckets.
        state.sortedSeconds = [...state.buckets.keys()].sort((a, b) => a - b);
        const startIdx = state.sortedSeconds.indexOf(chunkMin);
        const recent = new Map();
        for (let i = startIdx - 1; i >= 0; i--) {
            const s = state.sortedSeconds[i];
            if (chunkMin - s >= 10) break;
            const prevPicked = state.pickedBySecond.get(s);
            if (!prevPicked) continue;
            for (const item of prevPicked) {
                if (!recent.has(item._norm)) recent.set(item._norm, s);
            }
        }
        let lastChanged = chunkMax;
        for (let i = startIdx; i < state.sortedSeconds.length; i++) {
            const second = state.sortedSeconds[i];
            const prevPicked = state.pickedBySecond.get(second);
            const nextPicked = pickSecond(state.buckets.get(second), perSecond, second, recent);
            state.pickedBySecond.set(second, nextPicked);
            if (!samePicked(prevPicked, nextPicked)) lastChanged = second;
            if (second > lastChanged + 9) break;
        }
        const rebuilt = [];
        for (const second of state.sortedSeconds) {
            const picked = state.pickedBySecond.get(second);
            if (!picked?.length) continue;
            for (const item of stripNorm(picked)) rebuilt.push(item);
        }
        state.merged = rebuilt;
    }

    function thin(comments, perSecond) {
        const meta = comments && typeof comments === 'object' ? incrementalRawMeta.get(comments) : null;
        if (!meta) return thinUncached(comments, perSecond);
        let state = meta.streamState.cacheByRate.get(perSecond);
        if (state && state.processedChunks > meta.chunkCount) {
            // Snapshot from an earlier tick requested after later chunks arrived.
            return thinUncached(comments, perSecond);
        }
        if (!state) {
            meta.streamState.cacheByRate.clear();
            state = { processedChunks: 0, buckets: new Map(), sortedSeconds: [], pickedBySecond: new Map(), merged: [] };
            meta.streamState.cacheByRate.set(perSecond, state);
        }
        while (state.processedChunks < meta.chunkCount) {
            mergeChunkIntoState(state, meta.streamState.chunks[state.processedChunks], perSecond);
            state.processedChunks++;
        }
        return state.merged;
    }

    function color(value) {
        const hex = String(value || '').replace(/^#/, '').toLowerCase();
        return /^[0-9a-f]{6}$/.test(hex) && hex !== 'ffffff' ? `#${hex}` : undefined;
    }

    function parseIqiyiXml(text) {
        const items = [];
        for (const block of String(text).split('<bulletInfo>').slice(1)) {
            const field = name => block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] ?? '';
            const content = decodeEntities(field('content'));
            items.push({ text: content, time: Number(field('showTime')), color: color(field('color')), likes: Number(field('likeCount')) || 0 });
        }
        return items;
    }

    // Runs tasks a few at a time; onEach receives every result as it arrives.
    async function pool(tasks, limit, signal, onEach) {
        const results = new Array(tasks.length);
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, async () => {
            while (next < tasks.length) {
                if (signal?.aborted) return;
                const index = next++;
                try { results[index] = await tasks[index](); } catch { results[index] = null; }
                if (!signal?.aborted && results[index]) onEach?.(results[index]);
            }
        }));
        return results;
    }

    // Segment start times in the order to fetch them: nearest to where playback is first.
    function nearestFirst(starts, from) {
        return starts.map((start, index) => ({ start, index }))
            .sort((a, b) => Math.abs(a.start - from) - Math.abs(b.start - from) || a.start - b.start)
            .map(item => item.index);
    }

    async function getJson(url, signal) {
        const response = await fetch(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
    }

    const qqItems = page => (page?.barrage_list || []).map(item => {
        let style = {};
        try { style = JSON.parse(item.content_style || '{}') || {}; } catch { style = {}; }
        return { text: item.content, time: Number(item.time_offset) / 1000, color: color(style.color), likes: Number(item.up_count) || 0 };
    });

    async function loadQq({ vid }, { signal, from, onItems }) {
        const base = await getJson(`https://dm.video.qq.com/barrage/base/${vid}`, signal);
        const segments = Object.values(base?.segment_index || {}).sort((a, b) => Number(a.segment_start) - Number(b.segment_start));
        const order = nearestFirst(segments.map(segment => Number(segment.segment_start) / 1000), from);
        const pages = await pool(order.map(i => () => getJson(`https://dm.video.qq.com/barrage/segment/${vid}/${segments[i].segment_name}`, signal).then(qqItems)), CONCURRENCY, signal, onItems);
        return pages.flat().filter(Boolean);
    }

    function qiyiChunkWindow(from, duration, maxChunks = QIYI_WINDOW_CHUNKS) {
        const center = Math.max(0, Math.floor((Number(from) || 0) / QIYI_STEP_SECONDS));
        const hasDuration = Number.isFinite(duration) && duration > 0;
        if (hasDuration) {
            const total = Math.max(1, Math.ceil(duration / QIYI_STEP_SECONDS));
            return Array.from({ length: total }, (_, i) => i);
        }
        const start = Math.max(0, center - 1);
        return Array.from({ length: maxChunks }, (_, i) => start + i);
    }

    function canAttemptLazyUnit(failures, index, now) {
        const fail = failures?.get?.(index);
        if (!fail) return true;
        if (fail.attempts >= LAZY_RETRY_MAX) return false;
        return now >= fail.nextRetryAt;
    }

    function recordLazyFailure(failures, index, now = Date.now()) {
        if (!failures) return;
        const attempts = (failures.get(index)?.attempts || 0) + 1;
        // Allow one quick retry for transient blips, then back off and cap at LAZY_RETRY_MAX.
        const delay = attempts === 1 ? 0 : LAZY_RETRY_BACKOFF_MS * (2 ** (attempts - 2));
        failures.set(index, { attempts, nextRetryAt: now + delay });
    }

    function isLazyUnitDone(fetched, failures, index) {
        return fetched.has(index) || (failures?.get?.(index)?.attempts || 0) >= LAZY_RETRY_MAX;
    }

    async function fetchQiyiChunks(tvid, chunks, { signal, from, onItems, fetched, inFlight = new Set(), failures = null }) {
        const now = Date.now();
        const pending = chunks.filter(index => !fetched.has(index) && !inFlight.has(index) && canAttemptLazyUnit(failures, index, now));
        if (!pending.length) return [];
        const path = `https://cmts.iqiyi.com/bullet/${tvid.slice(-4, -2)}/${tvid.slice(-2)}/${tvid}_300_`;
        const order = nearestFirst(pending.map(index => index * QIYI_STEP_SECONDS), from);
        const orderedChunks = order.map(i => pending[i]);
        const pages = await pool(orderedChunks.map(index => async () => {
            inFlight.add(index);
            try {
                const file = await fetch(`${path}${index + 1}.z`, { signal, credentials: 'omit' });
                if (!file.ok) {
                    if (file.status === 404 && !signal?.aborted) {
                        fetched.add(index);
                        failures?.delete?.(index);
                    } else if (!signal?.aborted) {
                        recordLazyFailure(failures, index);
                    }
                    return [];
                }
                const stream = file.body.pipeThrough(new DecompressionStream('deflate'));
                const xml = await new Response(stream).text();
                const items = parseIqiyiXml(xml);
                if (!signal?.aborted) {
                    fetched.add(index);
                    failures?.delete?.(index);
                }
                return items;
            } catch {
                if (!signal?.aborted) recordLazyFailure(failures, index);
                return [];
            } finally {
                inFlight.delete(index);
            }
        }), CONCURRENCY, signal, onItems);
        return pages.flat().filter(Boolean);
    }

    async function loadQiyi({ id }, { signal, duration, from, onItems, fetched = new Set(), inFlight = new Set(), failures = null, state = null }) {
        if (typeof DecompressionStream === 'undefined') return [];
        const response = await fetch(`https://pcw-api.iq.com/api/decode/${id}?platformId=3&modeCode=intl&langCode=sg`, { signal, credentials: 'omit' });
        if (!response.ok) return [];
        // Keep the id as text: some exceed the safe integer range of JSON numbers.
        const tvid = (await response.text()).match(/"data"\s*:\s*"?(\d{5,})/)?.[1];
        if (!tvid) return [];
        if (state) state.tvid = tvid;
        // When duration is unknown, fetch a bounded window around playback instead of 24 blind requests.
        const chunks = qiyiChunkWindow(from, duration, QIYI_WINDOW_CHUNKS);
        return fetchQiyiChunks(tvid, chunks, { signal, from, onItems, fetched, inFlight, failures });
    }

    function mgtvMinuteWindow(from, duration, maxMinutes = MGTV_WINDOW_MINUTES) {
        const center = Math.max(0, Math.floor((Number(from) || 0) / 60));
        const hasDuration = Number.isFinite(duration) && duration > 0;
        const total = hasDuration ? Math.max(1, Math.ceil(duration / 60)) : center + maxMinutes;
        const start = hasDuration
            ? Math.max(0, Math.min(center - MGTV_WINDOW_BEFORE_MINUTES, total - maxMinutes))
            : Math.max(0, center - MGTV_WINDOW_BEFORE_MINUTES);
        const end = Math.min(total, start + maxMinutes);
        return Array.from({ length: Math.max(0, end - start) }, (_, i) => start + i);
    }

    async function fetchMgtvMinutes({ cid, vid }, minutes, { signal, from, onItems, fetched, inFlight = new Set(), failures = null }) {
        const now = Date.now();
        const pending = minutes.filter(minute => !fetched.has(minute) && !inFlight.has(minute) && canAttemptLazyUnit(failures, minute, now));
        if (!pending.length) return [];
        const order = nearestFirst(pending.map(minute => minute * 60), from);
        const orderedMinutes = order.map(i => pending[i]);
        const pages = await pool(orderedMinutes.map(minute => async () => {
            inFlight.add(minute);
            try {
                const page = await window.fetchVodApiJson(
                    `https://galaxy.bz.mgtv.com/rdbarrage?version=3.0.0&vid=${vid}&abroad=0&pid=0&os&uuid&deviceid&cid=${cid}&ticket&time=${minute * 60000}&mac&platform=0`,
                    API_CONFIG.search.headers, signal
                );
                if (signal?.aborted) return [];
                if (page === null || page === undefined) {
                    recordLazyFailure(failures, minute);
                    return [];
                }
                fetched.add(minute);
                failures?.delete?.(minute);
                return (page?.data?.items || []).map(item => ({
                    text: item.content, time: Number(item.time) / 1000, likes: Number(item.up) || 0
                }));
            } catch {
                if (!signal?.aborted) recordLazyFailure(failures, minute);
                return [];
            } finally {
                inFlight.delete(minute);
            }
        }), MGTV_CONCURRENCY, signal, onItems);
        return pages.flat().filter(Boolean);
    }

    async function loadMgtv({ cid, vid }, { signal, duration, from, onItems, fetched = new Set(), inFlight = new Set(), failures = null }) {
        // Never fall back to 7200s (120 proxied requests): fetch a bounded window around playback.
        const minutes = mgtvMinuteWindow(from, duration, MGTV_WINDOW_MINUTES);
        return fetchMgtvMinutes({ cid, vid }, minutes, { signal, from, onItems, fetched, inFlight, failures });
    }

    const LOADERS = { qq: loadQq, qiyi: loadQiyi, imgo: loadMgtv };

    // ---- 资源站插播的广告：弹幕时间按平台正片走，视频里多出来的广告段要跳过 ----
    // blocks 是播放列表里被 #EXT-X-DISCONTINUITY 隔开的各段 { start, duration }（秒）。
    // 视频比平台正片长出 extra 秒时，找出长度加起来正好是 extra 的几个短段（单段不超过 90 秒），就是广告。
    // 凑不准（误差超过 3 秒）就不猜，返回空数组，交给手动校准。
    const MAX_AD_BLOCK = 90;
    const AD_TOLERANCE = 3;
    function adBreaks(blocks, contentSeconds) {
        const list = (Array.isArray(blocks) ? blocks : []).filter(block => block.duration > 0);
        const total = list.reduce((sum, block) => sum + block.duration, 0);
        const extra = total - contentSeconds;
        if (!(contentSeconds > 0) || list.length < 2 || extra < AD_TOLERANCE || extra > total * 0.3) return [];
        const candidates = list.filter(block => block.duration <= MAX_AD_BLOCK)
            .sort((a, b) => a.duration - b.duration).slice(0, 14);
        let best = null;
        for (let mask = 1; mask < (1 << candidates.length); mask++) {
            let sum = 0;
            let count = 0;
            for (let i = 0; i < candidates.length; i++) if (mask & (1 << i)) { sum += candidates[i].duration; count++; }
            const error = Math.abs(sum - extra);
            if (!best || error < best.error - 0.01 || (Math.abs(error - best.error) <= 0.01 && count < best.count)) best = { mask, error, count };
        }
        if (!best || best.error > AD_TOLERANCE) return [];
        return candidates.filter((_, i) => best.mask & (1 << i))
            .map(block => ({ start: block.start, duration: block.duration }))
            .sort((a, b) => a.start - b.start);
    }

    // 平台正片里的第 t 秒在视频里是第几秒：每遇到一段排在它前面的广告就往后推
    function videoTime(t, breaks) {
        let shifted = t;
        for (const ad of breaks || []) {
            if (ad.start <= shifted) shifted += ad.duration;
            else break;
        }
        return shifted;
    }

    // 360 search results per title, kept for the session: every episode of a series needs the same
    // rows, and the search sometimes answers with no rows at all, so empty answers are retried.
    const searches = new Map();
    async function searchRows(title, signal) {
        const key = normalize(title);
        if (searches.has(key)) {
            const cached = searches.get(key);
            setBounded(searches, key, cached, SEARCH_CACHE_LIMIT);
            return cached;
        }
        let rows = [];
        for (let attempt = 0; attempt < 3 && !rows.length; attempt++) {
            if (attempt) {
                await new Promise(resolve => {
                    if (signal?.aborted) { resolve(); return; }
                    const onAbort = () => { clearTimeout(timer); resolve(); };
                    const timer = setTimeout(() => {
                        signal?.removeEventListener?.('abort', onAbort);
                        resolve();
                    }, 1500 * attempt);
                    signal?.addEventListener?.('abort', onAbort, { once: true });
                });
            }
            if (signal?.aborted) return [];
            const found = (await getJson(SEARCH_URL + encodeURIComponent(title), signal).catch(() => null))?.data?.longData?.rows;
            rows = Array.isArray(found) ? found : [];
        }
        if (rows.length) setBounded(searches, key, rows, SEARCH_CACHE_LIMIT);
        return rows;
    }

    // Find and load the comments of one episode. Resolves { raw, site, siteName, matched, seconds } or null
    // (seconds: the platform's runtime of the episode when known, 0 otherwise);
    // `thin` picks what is shown, so a density change needs no new download. onPartial gets the same
    // shape while segments are still arriving (those near `from`, the playback position, come first).
    async function load({ title, year, kind, index = 0, episodeName = '', duration = 0, from = 0, signal, onPartial }) {
        if (!title) return null;
        const rows = await searchRows(title, signal);
        let row = pickRow(rows, { title, year, kind });
        // 综艺的「沉浸版」在平台上是另一档节目
        if (row && /沉浸/.test(episodeName)) {
            const immersive = rows.find(other => other !== row && /沉浸/.test(other?.titleTxt || '') && normalize(other.titleTxt).startsWith(normalize(title)));
            if (immersive) row = immersive;
            episodeName = episodeName.replace(/沉浸版?/g, '');
        }
        if (!row) return null;
        const isVariety = SITE_ORDER.some(site => Array.isArray(row.playlinks?.[site]));
        const sources = isVariety ? await varietySources(row, episodeName, signal, duration) : sourcesFor(row, index);
        // A platform with only a handful of comments is not enough: try the next and keep the fullest.
        let best = null;
        for (const source of sources) {
            const meta = { site: source.site, siteName: SITE_NAMES[source.site], matched: row.titleTxt };
            const streamState = { chunks: [], cacheByRate: new Map() };
            const partialRaw = [];
            let lastPartialAt = 0;
            const onItems = items => {
                if (!items?.length) return;
                streamState.chunks.push(items);
                if (!best && typeof onPartial === 'function') {
                    for (const item of items) partialRaw.push(item);
                    const now = Date.now();
                    if (!lastPartialAt || now - lastPartialAt >= 1500) {
                        lastPartialAt = now;
                        const snapshot = partialRaw.slice();
                        incrementalRawMeta.set(snapshot, { streamState, chunkCount: streamState.chunks.length });
                        onPartial({ ...meta, raw: snapshot });
                    }
                }
            };
            const fetched = (source.site === 'imgo' || source.site === 'qiyi') ? new Set() : null;
            const inFlight = (source.site === 'imgo' || source.site === 'qiyi') ? new Set() : null;
            const failures = (source.site === 'imgo' || source.site === 'qiyi') ? new Map() : null;
            const loaderState = source.site === 'qiyi' ? { tvid: '' } : null;
            const raw = await LOADERS[source.site](source, { signal, duration, from, onItems, fetched, inFlight, failures, state: loaderState }).catch(() => []);
            if (signal?.aborted) return null;
            const canLazyLoad = Boolean(
                fetched && (
                    source.site === 'imgo'
                    || (source.site === 'qiyi' && loaderState?.tvid && !(Number.isFinite(duration) && duration > 0))
                )
            );
            if (raw.length > (best?.raw.length || 0) || (!best && canLazyLoad)) {
                best = { ...meta, raw, source, fetched, inFlight, failures, loaderState, streamState };
            }
            if (raw.length >= ENOUGH) break;
        }
        if (!best) return null;
        // 平台正片多长（芒果有），用来认出资源站插播的广告
        let seconds = best.source.seconds || 0;
        if (!seconds && best.site === 'imgo') {
            const list = await mgtvEpisodes(best.source.cid, best.source.vid, signal, { includeDates: isVariety }).catch(() => []);
            seconds = list.find(item => item.vid === String(best.source.vid))?.seconds || 0;
        }
        const result = { ...best, seconds };
        const streamState = best.streamState;
        if (streamState?.chunks.length) {
            incrementalRawMeta.set(result.raw, { streamState, chunkCount: streamState.chunks.length });
        }
        const appendLazyItems = items => {
            if (!items.length) return;
            if (streamState && !streamState.chunks.length && result.raw.length) {
                streamState.chunks.push(result.raw.slice());
            }
            for (const item of items) result.raw.push(item);
            if (streamState) {
                streamState.chunks.push(items);
                incrementalRawMeta.set(result.raw, { streamState, chunkCount: streamState.chunks.length });
            }
        };
        if (best.site === 'imgo' && best.fetched) {
            const mgtvSource = best.source;
            const fetched = best.fetched;
            const inFlight = best.inFlight || new Set();
            const failures = best.failures || new Map();
            let loadingMore = false;
            result.loadAround = (position, totalDuration = seconds || duration, onUpdate = null) => {
                if (loadingMore || signal?.aborted) return Promise.resolve(0);
                const pos = Math.max(0, Number(position) || 0);
                const center = Math.floor(pos / 60);
                const hasDuration = Number.isFinite(totalDuration) && totalDuration > 0;
                const maxMinute = hasDuration ? Math.max(1, Math.ceil(totalDuration / 60)) : Infinity;
                let nextUnfetched = center;
                while (nextUnfetched < maxMinute && isLazyUnitDone(fetched, failures, nextUnfetched)) nextUnfetched++;
                if (nextUnfetched >= maxMinute) return Promise.resolve(0);
                // Prefetch the next window when less than 2 minutes remain in the current fetched range.
                if (nextUnfetched * 60 - pos >= LAZY_PREFETCH_SECONDS) return Promise.resolve(0);
                const fetchFrom = nextUnfetched > center ? nextUnfetched * 60 : pos;
                const now = Date.now();
                const minutes = mgtvMinuteWindow(fetchFrom, totalDuration, MGTV_LAZY_STEP_MINUTES)
                    .filter(minute => !fetched.has(minute) && !inFlight.has(minute) && canAttemptLazyUnit(failures, minute, now));
                if (!minutes.length) return Promise.resolve(0);
                loadingMore = true;
                return fetchMgtvMinutes(mgtvSource, minutes, { signal, from: fetchFrom, fetched, inFlight, failures })
                    .then(items => {
                        if (!signal?.aborted && items.length) {
                            appendLazyItems(items);
                            onUpdate?.(result);
                        }
                        return items.length;
                    })
                    .catch(() => 0)
                    .finally(() => { loadingMore = false; });
            };
        } else if (best.site === 'qiyi' && best.fetched && best.loaderState?.tvid && !(Number.isFinite(duration) && duration > 0)) {
            const tvid = best.loaderState.tvid;
            const fetched = best.fetched;
            const inFlight = best.inFlight || new Set();
            const failures = best.failures || new Map();
            let loadingMore = false;
            result.loadAround = (position, totalDuration = seconds || duration, onUpdate = null) => {
                if (loadingMore || signal?.aborted) return Promise.resolve(0);
                const pos = Math.max(0, Number(position) || 0);
                const center = Math.floor(pos / QIYI_STEP_SECONDS);
                const hasDuration = Number.isFinite(totalDuration) && totalDuration > 0;
                const maxChunk = hasDuration ? Math.max(1, Math.ceil(totalDuration / QIYI_STEP_SECONDS)) : Infinity;
                let nextUnfetched = center;
                while (nextUnfetched < maxChunk && isLazyUnitDone(fetched, failures, nextUnfetched)) nextUnfetched++;
                if (nextUnfetched >= maxChunk) return Promise.resolve(0);
                if (nextUnfetched * QIYI_STEP_SECONDS - pos >= LAZY_PREFETCH_SECONDS) return Promise.resolve(0);
                const now = Date.now();
                const chunks = [];
                for (let idx = nextUnfetched; idx < Math.min(maxChunk, nextUnfetched + QIYI_LAZY_CHUNKS); idx++) {
                    if (!fetched.has(idx) && !inFlight.has(idx) && canAttemptLazyUnit(failures, idx, now)) chunks.push(idx);
                }
                if (!chunks.length) return Promise.resolve(0);
                loadingMore = true;
                return fetchQiyiChunks(tvid, chunks, { signal, from: nextUnfetched * QIYI_STEP_SECONDS, fetched, inFlight, failures })
                    .then(items => {
                        if (!signal?.aborted && items.length) {
                            appendLazyItems(items);
                            onUpdate?.(result);
                        }
                        return items.length;
                    })
                    .catch(() => 0)
                    .finally(() => { loadingMore = false; });
            };
        }
        delete result.source;
        delete result.fetched;
        delete result.inFlight;
        delete result.failures;
        delete result.loaderState;
        delete result.streamState;
        return result;
    }

    window.Danmaku = { load, thin, SITE_NAMES, logic: { adBreaks, videoTime, episodeFeatures, matchEpisode, varietySources, cleanText, normalize, pickRow, sourceFor, sourcesFor, parseSourceUrl, thin, parseIqiyiXml, color, nearestFirst } };
})();
