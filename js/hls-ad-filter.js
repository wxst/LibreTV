// Removes ad breaks that collection sites splice into VOD playlists.
//
// An inserted ad is a short run of segments wrapped in #EXT-X-DISCONTINUITY
// whose files come from somewhere other than the episode itself: another
// directory/host, or (same directory) a different file-name length.
// Some sites name the ad files exactly like the episode's, so a short break
// (at most a minute, next to long stretches of the episode) is also an ad when
//  - the same clip comes back: another short break has the same segment lengths, or
//  - its frame rate differs: the episode's segment lengths are whole frames at
//    one rate (say 23.976 fps) and none of the break's are.
// Anything that does not clearly look like that is left untouched, and when
// nothing is removed the playlist is returned byte-for-byte.
(() => {
    const MAX_BREAK_SECONDS = 120; // a single ad break longer than this is treated as content
    const MAX_AD_SHARE = 0.3; // never drop more than this share of the runtime
    const MAX_BREAKS = 12; // more "breaks" than this means mixed content, not ads (a long film can carry 7–8)
    const MIN_DIR_SHARE = 0.6; // the episode's own directory must clearly dominate
    const MIN_NAME_SHARE = 0.8; // and its file names must share one length
    const LOOKALIKE_MAX_SECONDS = 60; // ads named like the episode: only breaks this short
    const CONTENT_MIN_SECONDS = 120; // ... next to stretches of the episode at least this long
    const FRAME_SECONDS = [1001 / 24000, 1 / 24, 1 / 25, 1001 / 30000, 1 / 30, 1 / 50, 1001 / 60000, 1 / 60];
    const FRAME_TOLERANCE = 0.0015; // seconds; playlists round lengths to the microsecond or so
    const MIN_GRID_SHARE = 0.97; // the episode's own segments that must be whole frames

    // Tags that describe only the immediately following segment and go away with it.
    const SEGMENT_TAG = /^#(?:EXTINF|EXT-X-BYTERANGE|EXT-X-PROGRAM-DATE-TIME|EXT-X-GAP)\b/;
    // Playlist-level or persistent state tags that must never be absorbed into a single segment's pending list.
    const PLAYLIST_STATE_TAG = /^#(?:EXTM3U|EXT-X-VERSION|EXT-X-TARGETDURATION|EXT-X-MEDIA-SEQUENCE|EXT-X-DISCONTINUITY-SEQUENCE|EXT-X-PLAYLIST-TYPE|EXT-X-KEY|EXT-X-MAP|EXT-X-INDEPENDENT-SEGMENTS|EXT-X-START|EXT-X-I-FRAMES-ONLY|EXT-X-ENDLIST|EXT-X-BITRATE|EXT-X-DATERANGE)\b/;
    const KEY_TAG = /^#EXT-X-KEY:/;
    const MAP_TAG = /^#EXT-X-MAP:/;
    const BYTERANGE_TAG = /^#EXT-X-BYTERANGE:(.*)$/;
    const BYTERANGE_VALUE = /^\s*(\d+)(?:@(\d+))?\s*$/;
    const MEDIA_SEQUENCE_TAG = /^#EXT-X-MEDIA-SEQUENCE:\s*(\d+)\s*$/;
    const DISCONTINUITY = /^#EXT-X-DISCONTINUITY\s*$/;
    const IV_MASK_128 = (1n << 128n) - 1n;

    function formatIvHex(seq) {
        const n = typeof seq === 'bigint' ? seq : BigInt(seq);
        return '0x' + (n & IV_MASK_128).toString(16).padStart(32, '0');
    }

    function parseKeyTag(line) {
        const attrs = Object.create(null);
        const raw = line.slice('#EXT-X-KEY:'.length);
        for (const match of raw.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
            attrs[match[1]] = match[2];
        }
        const method = String(attrs.METHOD || '').replace(/^"|"$/g, '').trim().toUpperCase();
        const uri = attrs.URI !== undefined ? attrs.URI.replace(/^"|"$/g, '') : '';
        const hasIv = Object.prototype.hasOwnProperty.call(attrs, 'IV') && String(attrs.IV).trim() !== '';
        const keyFormat = attrs.KEYFORMAT !== undefined
            ? attrs.KEYFORMAT.replace(/^"|"$/g, '')
            : 'identity';
        const needsExplicitIv = (method === 'AES-128' || method === 'SAMPLE-AES') && keyFormat === 'identity' && !hasIv;
        return { line, method, uri, hasIv, keyFormat, needsExplicitIv };
    }

    function parseMapTag(line) {
        const attrs = Object.create(null);
        const raw = line.slice('#EXT-X-MAP:'.length);
        for (const match of raw.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
            attrs[match[1]] = match[2];
        }
        const uri = attrs.URI !== undefined ? attrs.URI.replace(/^"|"$/g, '') : '';
        return { line, uri };
    }

    function withExplicitIv(keyLine, seq) {
        return `${keyLine.replace(/,\s*$/, '')},IV=${formatIvHex(seq)}`;
    }

    function applyKeyToState(stateMap, parsedKey) {
        if (parsedKey.method === 'NONE') {
            stateMap.clear();
            stateMap.set('identity', parsedKey);
            return;
        }
        stateMap.set(parsedKey.keyFormat, parsedKey);
    }

    function hasActiveEncryption(stateMap) {
        for (const key of stateMap.values()) {
            if (key.method && key.method !== 'NONE') return true;
        }
        return false;
    }

    function hasMapApplicableEncryption(stateMap) {
        for (const key of stateMap.values()) {
            if (!key.method || key.method === 'NONE') continue;
            // Per RFC 8216 §4.3.2.5, AES-128 on EXT-X-MAP requires an explicit IV;
            // never expose a fabricated per-segment sequence IV to an init section.
            if (key.needsExplicitIv) continue;
            return true;
        }
        return false;
    }

    function isMainHeaderUriCandidate(uri, dominantDir, adDir, baseUrl) {
        if (!uri) return false;
        const rawUri = unwrapProxy(uri);
        const rawBase = baseUrl ? unwrapProxy(baseUrl) : undefined;
        let resolved;
        try {
            resolved = new URL(rawUri, rawBase || undefined);
        } catch {
            // Non-URL or opaque DRM key URIs cannot be attributed to an ad origin; keep as fallback.
            return true;
        }
        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
            return true;
        }
        const slash = resolved.pathname.lastIndexOf('/');
        const uriDir = resolved.origin + resolved.pathname.slice(0, slash + 1);
        if (uriDir === dominantDir) return true;
        if (adDir) {
            if (uriDir === adDir) return false;
            try {
                const adOrigin = new URL(adDir).origin;
                const dominantOrigin = new URL(dominantDir).origin;
                if (resolved.origin === adOrigin && adOrigin !== dominantOrigin) {
                    return false;
                }
            } catch {}
        }
        return true;
    }

    function isMainHeaderKeyCandidate(key, dominantDir, adDir, baseUrl) {
        if (!key || key.method === 'NONE' || !key.uri) return false;
        return isMainHeaderUriCandidate(key.uri, dominantDir, adDir, baseUrl);
    }

    function isMainHeaderMapCandidate(map, dominantDir, adDir, baseUrl) {
        if (!map || !map.uri) return false;
        return isMainHeaderUriCandidate(map.uri, dominantDir, adDir, baseUrl);
    }

    function parse(text) {
        const items = [];
        let pending = [];
        let duration = 0;
        let block = 0;
        for (const raw of String(text).split(/\r?\n/)) {
            const line = raw.trim();
            if (!line) continue;
            if (DISCONTINUITY.test(line)) {
                if (pending.length) return null; // a tag split from its segment: leave it alone
                items.push({ kind: 'disc' });
                block++;
                continue;
            }
            if (line.startsWith('#')) {
                if (line.startsWith('#EXTINF')) {
                    duration = parseFloat(line.slice(line.indexOf(':') + 1)) || 0;
                }
                if (SEGMENT_TAG.test(line)) {
                    pending.push(line);
                } else if (pending.length && !PLAYLIST_STATE_TAG.test(line)) {
                    pending.push(line);
                } else {
                    items.push({ kind: 'tag', line });
                }
                continue;
            }
            items.push({ kind: 'seg', lines: [...pending, line], uri: line, duration, block });
            pending = [];
            duration = 0;
        }
        if (pending.length) return null;
        return items;
    }

    function unwrapProxy(value) {
        const raw = String(value || '').trim();
        if (!raw) return raw;
        const sharedParse = typeof window !== 'undefined' ? window.SourceUtils?.parseProxyUrl : null;
        if (typeof sharedParse === 'function') {
            return sharedParse(raw)?.targetUrl || raw;
        }
        const decodeProxyTarget = encoded => {
            if (!encoded) return '';
            try {
                const decoded = decodeURIComponent(encoded);
                return /^https?:\/\//i.test(decoded) ? decoded : '';
            } catch {
                return '';
            }
        };
        const match = /^\/proxy\/([^?#]+)/.exec(raw);
        if (match) {
            return decodeProxyTarget(match[1]) || raw;
        }
        const runtimeOrigin = (typeof location !== 'undefined' && location?.origin && location.origin !== 'null')
            ? location.origin
            : '';
        if (!runtimeOrigin) return raw;
        try {
            const parsed = new URL(raw, runtimeOrigin);
            if (parsed.origin === runtimeOrigin && parsed.pathname.startsWith('/proxy/')) {
                const target = decodeProxyTarget(parsed.pathname.slice('/proxy/'.length));
                if (target) return target;
            }
        } catch {}
        return raw;
    }

    function locate(uri, baseUrl) {
        const rawUri = unwrapProxy(uri);
        const rawBase = baseUrl ? unwrapProxy(baseUrl) : undefined;
        const url = new URL(rawUri, rawBase || undefined);
        const slash = url.pathname.lastIndexOf('/');
        const name = url.pathname.slice(slash + 1);
        const counterMatch = /^(.*\D)(\d+)(\.[a-z0-9]+)?$/i.exec(name);
        return {
            resolvedUri: url.href,
            dir: url.origin + url.pathname.slice(0, slash + 1),
            nameLength: name.length,
            numericName: /^\d+(?:\.[a-z0-9]+)?$/i.test(name),
            counter: counterMatch
                ? {
                    template: `${counterMatch[1]}\0${(counterMatch[3] || '').toLowerCase()}`,
                    digits: counterMatch[2].length,
                    value: Number(counterMatch[2])
                }
                : null
        };
    }

    function isPrefixedCounterSeries(own, weight) {
        const tpl = dominant(own.map(seg => [seg.where.counter ? seg.where.counter.template : null, weight(seg)]));
        if (!tpl.key || tpl.share < MIN_DIR_SHARE) return false;
        const series = own.filter(seg => seg.where.counter && seg.where.counter.template === tpl.key);
        if (series.length < 2) return false;

        const byDigits = new Map();
        let nonDecreasingSteps = 0;
        let increasingCrossings = 0;
        let prev = null;
        for (const seg of series) {
            const { digits, value } = seg.where.counter;
            if (!Number.isSafeInteger(value)) return false;
            const bucket = byDigits.get(digits);
            if (!bucket) {
                byDigits.set(digits, { min: value, max: value });
            } else {
                if (value < bucket.min) bucket.min = value;
                if (value > bucket.max) bucket.max = value;
            }
            if (prev !== null) {
                if (value >= prev.value) nonDecreasingSteps++;
                if (value > prev.value && digits > prev.digits) increasingCrossings++;
            }
            prev = seg.where.counter;
        }
        if (byDigits.size < 2 || increasingCrossings < 1) return false;
        if (nonDecreasingSteps / (series.length - 1) < 0.8) return false;
        const lens = [...byDigits.keys()].sort((a, b) => a - b);
        for (let i = 0; i < lens.length - 1; i++) {
            if (byDigits.get(lens[i]).max >= byDigits.get(lens[i + 1]).min) return false;
        }
        return true;
    }

    function dominant(entries) {
        const totals = new Map();
        let sum = 0;
        for (const [key, weight] of entries) {
            totals.set(key, (totals.get(key) || 0) + weight);
            sum += weight;
        }
        let best = null;
        let bestWeight = 0;
        for (const [key, weight] of totals) {
            if (weight > bestWeight) {
                best = key;
                bestWeight = weight;
            }
        }
        return { key: best, share: sum > 0 ? bestWeight / sum : 0 };
    }

    const seconds = list => list.reduce((sum, seg) => sum + seg.duration, 0);
    const wholeFrames = (duration, frame) => {
        const frames = Math.round(duration / frame);
        return frames > 0 && Math.abs(duration - frames * frame) <= FRAME_TOLERANCE;
    };

    // Short breaks that are ads although their files are named like the episode's (see the top).
    function lookalikeAdBlocks(blocks) {
        const found = new Set();
        const all = [...blocks].map(([id, list]) => ({ id, list, seconds: seconds(list) }));
        const content = all.filter(block => block.seconds >= CONTENT_MIN_SECONDS);
        const short = all.filter(block => block.seconds <= LOOKALIKE_MAX_SECONDS && block.list.length >= 2);
        if (!content.length || !short.length) return found;

        const signature = block => block.list.map(seg => seg.duration.toFixed(2)).join(',');
        const repeats = new Map();
        for (const block of short) repeats.set(signature(block), (repeats.get(signature(block)) || 0) + 1);
        // Equal-length segments throughout (6, 6, 6…) can be the episode cut into even pieces: not proof.
        const uneven = block => block.list.some(seg => seg.duration.toFixed(2) !== block.list[0].duration.toFixed(2));
        for (const block of short) if (uneven(block) && repeats.get(signature(block)) >= 2) found.add(block.id);

        const own = content.flatMap(block => block.list);
        const ownSeconds = seconds(own);
        const episodeFrames = FRAME_SECONDS.filter(frame =>
            own.reduce((sum, seg) => sum + (wholeFrames(seg.duration, frame) ? seg.duration : 0), 0) >= ownSeconds * MIN_GRID_SHARE);
        if (episodeFrames.length) {
            for (const block of short) {
                if (block.list.every(seg => !episodeFrames.some(frame => wholeFrames(seg.duration, frame)))) found.add(block.id);
            }
        }
        return found;
    }

    function findAdBlocks(segments, total) {
        const weight = seg => seg.duration > 0 ? seg.duration : 1;
        const dir = dominant(segments.map(seg => [seg.where.dir, weight(seg)]));
        if (dir.share < MIN_DIR_SHARE) return null;
        const own = segments.filter(seg => seg.where.dir === dir.key);
        const name = dominant(own.map(seg => [seg.where.nameLength, weight(seg)]));
        // Counter names ("9.ts", "10.ts", "seg9.ts".."seg1019.ts") change length as they grow, so length says nothing there.
        const lengthIsSignature = name.share >= MIN_NAME_SHARE &&
            !own.some(seg => seg.where.numericName) &&
            !isPrefixedCounterSeries(own, weight);
        const foreign = seg => seg.where.dir !== dir.key ||
            (lengthIsSignature && seg.where.nameLength !== name.key);

        const blocks = new Map();
        for (const seg of segments) {
            if (!blocks.has(seg.block)) blocks.set(seg.block, []);
            blocks.get(seg.block).push(seg);
        }
        const order = [...blocks.keys()].sort((a, b) => a - b);
        const lookalikes = lookalikeAdBlocks(blocks);
        const adBlocks = new Set();
        let breaks = 0;
        let breakSeconds = 0;
        let removedSeconds = 0;
        let previousWasAd = false;
        for (const id of order) {
            const list = blocks.get(id);
            const isAd = list.every(foreign) || lookalikes.has(id);
            if (!isAd) {
                previousWasAd = false;
                continue;
            }
            const length = seconds(list);
            if (!previousWasAd) {
                breaks++;
                breakSeconds = 0;
            }
            breakSeconds += length;
            removedSeconds += length;
            if (breakSeconds > MAX_BREAK_SECONDS || breaks > MAX_BREAKS) return null;
            adBlocks.add(id);
            previousWasAd = true;
        }
        if (!adBlocks.size || adBlocks.size === order.length || removedSeconds > total * MAX_AD_SHARE) return null;
        return { adBlocks, removedSeconds, dominantDir: dir.key };
    }

    function filterPlaylist(text, baseUrl) {
        const unchanged = { content: text, removedSegments: 0, removedSeconds: 0 };
        if (typeof text !== 'string' || !text.includes('#EXT-X-DISCONTINUITY')) return unchanged;
        try {
            const items = parse(text);
            if (!items) return unchanged;
            const segments = items.filter(item => item.kind === 'seg');
            if (new Set(segments.map(seg => seg.block)).size < 2) return unchanged;
            const total = segments.reduce((sum, seg) => sum + seg.duration, 0);
            if (!(total > 0)) return unchanged;
            for (const seg of segments) seg.where = locate(seg.uri, baseUrl);

            const found = findAdBlocks(segments, total);
            if (!found) return unchanged;

            let origMediaSeq = 0n;
            let hasMediaSeqTag = false;
            for (const item of items) {
                if (item.kind === 'tag') {
                    const match = MEDIA_SEQUENCE_TAG.exec(item.line);
                    if (match) {
                        origMediaSeq = BigInt(match[1]);
                        hasMediaSeqTag = true;
                        break;
                    }
                }
            }
            for (let i = 0; i < segments.length; i++) {
                segments[i].origSeq = origMediaSeq + BigInt(i);
            }
            const firstKept = segments.find(seg => !found.adBlocks.has(seg.block));
            if (!firstKept) return unchanged;
            const outputMediaSeq = firstKept.origSeq;
            const needInsertMediaSeq = !hasMediaSeqTag && outputMediaSeq !== origMediaSeq;

            // Pre-scan RFC 8216 §4.3.2.2 #EXT-X-BYTERANGE offsets so implicit sub-ranges can be
            // rewritten with explicit @<origOffset> whenever removed/non-contiguous segments precede them.
            let prevOrigUri = null;
            let prevOrigByteEnd = null;
            for (const seg of segments) {
                let tagIndex = -1;
                let tagCount = 0;
                for (let idx = 0; idx < seg.lines.length - 1; idx++) {
                    if (BYTERANGE_TAG.test(seg.lines[idx])) {
                        tagIndex = idx;
                        tagCount++;
                    }
                }
                if (tagCount > 1) return unchanged;
                if (tagCount === 0) {
                    seg.byteRange = null;
                    prevOrigUri = seg.where.resolvedUri;
                    prevOrigByteEnd = null;
                    continue;
                }
                const rawVal = BYTERANGE_TAG.exec(seg.lines[tagIndex])[1];
                const match = BYTERANGE_VALUE.exec(rawVal);
                if (!match) {
                    seg.byteRange = null;
                    prevOrigUri = seg.where.resolvedUri;
                    prevOrigByteEnd = null;
                    if (!found.adBlocks.has(seg.block)) return unchanged;
                    continue;
                }
                const length = BigInt(match[1]);
                const implicit = match[2] === undefined;
                let origOffset = null;
                if (!implicit) {
                    origOffset = BigInt(match[2]);
                } else if (prevOrigUri === seg.where.resolvedUri && prevOrigByteEnd !== null) {
                    origOffset = prevOrigByteEnd;
                }
                const endOffset = origOffset !== null ? origOffset + length : null;
                if (implicit && origOffset === null && !found.adBlocks.has(seg.block)) {
                    return unchanged;
                }
                seg.byteRange = { tagIndex, length, implicit, origOffset, endOffset };
                prevOrigUri = seg.where.resolvedUri;
                prevOrigByteEnd = endOffset;
            }

            const output = [];
            const mainKeys = new Map();
            const emittedKeys = new Map();
            const pendingState = [];
            const headerFallback = [];
            let mainMap = null;
            let emittedMap = null;
            let emittedMapKeySig = '';
            let emittedEncrypted = false;
            let emittedSegment = false;
            let pendingDiscontinuity = false;
            let seenAnySegment = false;
            let seenDiscontinuity = false;
            let adDroppedKey = false;
            let adClearedKey = false;
            let removedSegments = 0;
            let keptSegments = 0;
            let insertedMediaSeq = false;
            let lastEmittedUri = null;
            let lastEmittedByteEnd = null;
            let droppedSinceLastEmitted = false;

            const emitNoneKey = (noneLine = '#EXT-X-KEY:METHOD=NONE') => {
                if (emittedEncrypted || (emittedKeys.size && !(emittedKeys.size === 1 && emittedKeys.get('identity') === noneLine))) {
                    output.push(noneLine);
                    emittedKeys.clear();
                    emittedKeys.set('identity', noneLine);
                    emittedEncrypted = false;
                }
            };

            const syncEmittedKeys = (desiredEntries, { forceReemit = false, noneLine = '', onlyClearIfEncrypted = false } = {}) => {
                if (!desiredEntries.length) {
                    if (!onlyClearIfEncrypted || emittedEncrypted) {
                        emitNoneKey(noneLine || '#EXT-X-KEY:METHOD=NONE');
                    }
                    return;
                }
                const desiredFmts = new Set(desiredEntries.map(([fmt]) => fmt));
                let hasStaleActiveFmt = false;
                if (emittedEncrypted) {
                    for (const fmt of emittedKeys.keys()) {
                        if (!desiredFmts.has(fmt)) {
                            hasStaleActiveFmt = true;
                            break;
                        }
                    }
                }
                if (hasStaleActiveFmt) emitNoneKey();
                if (!emittedEncrypted) emittedKeys.clear();
                for (const [fmt, line] of desiredEntries) {
                    if (emittedKeys.get(fmt) !== line || forceReemit) {
                        output.push(line);
                        emittedKeys.set(fmt, line);
                        emittedEncrypted = true;
                    }
                }
            };

            const emitMapEntry = (map, mapEncrypted) => {
                const desiredMapKeys = [];
                if (mapEncrypted) {
                    for (const [fmt, key] of mainKeys) {
                        if (!key.method || key.method === 'NONE' || key.needsExplicitIv) continue;
                        desiredMapKeys.push([fmt, key.line]);
                    }
                }
                const mapKeySig = desiredMapKeys.map(([fmt, line]) => `${fmt}=${line}`).sort().join('\n');
                if (emittedMap !== map.line || emittedMapKeySig !== mapKeySig) {
                    syncEmittedKeys(desiredMapKeys, { onlyClearIfEncrypted: true });
                    output.push(map.line);
                    emittedMap = map.line;
                    emittedMapKeySig = mapKeySig;
                }
            };

            const emitKeysForSegment = (origSeq, newSeq) => {
                if (!mainKeys.size) return;
                if (mainKeys.size === 1 && mainKeys.get('identity')?.method === 'NONE') {
                    syncEmittedKeys([], { noneLine: mainKeys.get('identity').line });
                    adDroppedKey = false;
                    return;
                }
                const desiredEntries = [];
                for (const [fmt, key] of mainKeys) {
                    if (!key.method || key.method === 'NONE') continue;
                    const desired = (key.needsExplicitIv && newSeq !== origSeq)
                        ? withExplicitIv(key.line, origSeq)
                        : key.line;
                    desiredEntries.push([fmt, desired]);
                }
                syncEmittedKeys(desiredEntries, { forceReemit: adDroppedKey });
                adDroppedKey = false;
            };

            for (const item of items) {
                if (item.kind === 'tag') {
                    if (KEY_TAG.test(item.line)) {
                        pendingState.push({ type: 'key', key: parseKeyTag(item.line) });
                        continue;
                    }
                    if (MAP_TAG.test(item.line)) {
                        pendingState.push({ type: 'map', map: parseMapTag(item.line), origClearedByAd: adClearedKey });
                        continue;
                    }
                    if (MEDIA_SEQUENCE_TAG.test(item.line)) {
                        output.push(`#EXT-X-MEDIA-SEQUENCE:${outputMediaSeq}`);
                        continue;
                    }
                    output.push(item.line);
                    if (needInsertMediaSeq && !insertedMediaSeq && item.line === '#EXTM3U') {
                        output.push(`#EXT-X-MEDIA-SEQUENCE:${outputMediaSeq}`);
                        insertedMediaSeq = true;
                    }
                } else if (item.kind === 'disc') {
                    seenDiscontinuity = true;
                    pendingDiscontinuity = true;
                } else if (found.adBlocks.has(item.block)) {
                    const isPreRollHeader = !seenAnySegment && !seenDiscontinuity && item.block === 0;
                    if (pendingState.length) {
                        for (const entry of pendingState) {
                            if (entry.type === 'key') {
                                if (isPreRollHeader) {
                                    if (isMainHeaderKeyCandidate(entry.key, found.dominantDir, item.where?.dir, baseUrl)) {
                                        headerFallback.push({ ...entry, fromFallback: true });
                                    }
                                } else if (hasActiveEncryption(mainKeys)) {
                                    adDroppedKey = true;
                                }
                                adClearedKey = entry.key.method === 'NONE';
                            } else if (entry.type === 'map') {
                                if (isPreRollHeader && isMainHeaderMapCandidate(entry.map, found.dominantDir, item.where?.dir, baseUrl)) {
                                    for (let idx = headerFallback.length - 1; idx >= 0; idx--) {
                                        if (headerFallback[idx].type === 'map') headerFallback.splice(idx, 1);
                                    }
                                    headerFallback.push({ ...entry, fromFallback: true });
                                }
                            }
                        }
                        pendingState.length = 0;
                    }
                    // Drop ad-segment tags; keep only rare custom non-segment tags (PLAYLIST_STATE_TAG is already excluded by parse()).
                    for (const line of item.lines.slice(0, -1)) {
                        if (!SEGMENT_TAG.test(line)) {
                            output.push(line);
                        }
                    }
                    seenAnySegment = true;
                    removedSegments++;
                    droppedSinceLastEmitted = true;
                } else {
                    const newSeq = outputMediaSeq + BigInt(keptSegments);
                    if (pendingDiscontinuity && emittedSegment) output.push('#EXT-X-DISCONTINUITY');
                    pendingDiscontinuity = false;

                    const hasPendingKey = pendingState.some(entry => entry.type === 'key');
                    const hasPendingMap = pendingState.some(entry => entry.type === 'map');
                    const effectiveOps = [];
                    if (headerFallback.length) {
                        for (const entry of headerFallback) {
                            if (entry.type === 'key' && !mainKeys.size && !hasPendingKey) {
                                effectiveOps.push(entry);
                            } else if (entry.type === 'map' && !mainMap && !hasPendingMap) {
                                effectiveOps.push(entry);
                            }
                        }
                        headerFallback.length = 0;
                    }
                    if (pendingState.length) {
                        effectiveOps.push(...pendingState);
                        pendingState.length = 0;
                    }

                    let nonFallbackKeySeen = false;
                    let fallbackKeySeen = false;
                    for (let idx = 0; idx < effectiveOps.length; idx++) {
                        const entry = effectiveOps[idx];
                        if (entry.type === 'key') {
                            applyKeyToState(mainKeys, entry.key);
                            adDroppedKey = false;
                            adClearedKey = false;
                            if (entry.fromFallback) fallbackKeySeen = true;
                            else nonFallbackKeySeen = true;
                        } else if (entry.type === 'map') {
                            const hasLaterKey = effectiveOps.slice(idx + 1).some(next => next.type === 'key');
                            let mapEncrypted;
                            if (nonFallbackKeySeen) {
                                mapEncrypted = hasMapApplicableEncryption(mainKeys);
                            } else if (entry.origClearedByAd) {
                                mapEncrypted = false;
                            } else if (fallbackKeySeen) {
                                mapEncrypted = hasMapApplicableEncryption(mainKeys);
                            } else {
                                mapEncrypted = (adDroppedKey && hasLaterKey) ? false : hasMapApplicableEncryption(mainKeys);
                            }
                            emitMapEntry(entry.map, mapEncrypted);
                            mainMap = entry.map;
                        }
                    }
                    adClearedKey = false;

                    emitKeysForSegment(item.origSeq, newSeq);
                    let linesToEmit = item.lines;
                    if (item.byteRange) {
                        if (
                            item.byteRange.implicit &&
                            (
                                droppedSinceLastEmitted ||
                                lastEmittedUri !== item.where.resolvedUri ||
                                lastEmittedByteEnd !== item.byteRange.origOffset
                            )
                        ) {
                            linesToEmit = item.lines.slice();
                            linesToEmit[item.byteRange.tagIndex] = `#EXT-X-BYTERANGE:${item.byteRange.length}@${item.byteRange.origOffset}`;
                        }
                        lastEmittedUri = item.where.resolvedUri;
                        lastEmittedByteEnd = item.byteRange.endOffset;
                    } else {
                        lastEmittedUri = item.where.resolvedUri;
                        lastEmittedByteEnd = null;
                    }
                    droppedSinceLastEmitted = false;
                    output.push(...linesToEmit);
                    seenAnySegment = true;
                    emittedSegment = true;
                    keptSegments++;
                }
            }
            return {
                content: output.join('\n') + '\n',
                removedSegments,
                removedSeconds: found.removedSeconds
            };
        } catch (error) {
            console.warn('广告分片识别失败，保留原始播放列表:', error);
            return unchanged;
        }
    }

    window.HlsAdFilter = { filterPlaylist };
})();
