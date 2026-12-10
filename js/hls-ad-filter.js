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

    // Tags that describe only the following segment and go away with it.
    const SEGMENT_TAG = /^#(?:EXTINF|EXT-X-BYTERANGE|EXT-X-PROGRAM-DATE-TIME|EXT-X-GAP)\b/;
    const DISCONTINUITY = /^#EXT-X-DISCONTINUITY\s*$/;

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
                if (pending.length || SEGMENT_TAG.test(line)) pending.push(line);
                else items.push({ kind: 'tag', line });
                continue;
            }
            items.push({ kind: 'seg', lines: [...pending, line], uri: line, duration, block });
            pending = [];
            duration = 0;
        }
        if (pending.length) return null;
        return items;
    }

    function locate(uri, baseUrl) {
        const url = new URL(uri, baseUrl || undefined);
        const slash = url.pathname.lastIndexOf('/');
        const name = url.pathname.slice(slash + 1);
        return {
            dir: url.origin + url.pathname.slice(0, slash + 1),
            nameLength: name.length,
            numericName: /^\d+(?:\.[a-z0-9]+)?$/i.test(name)
        };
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
        // Counter names ("9.ts", "10.ts") change length as they grow, so length says nothing there.
        const lengthIsSignature = name.share >= MIN_NAME_SHARE && !own.some(seg => seg.where.numericName);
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
        return { adBlocks, removedSeconds };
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

            const output = [];
            let emittedSegment = false;
            let pendingDiscontinuity = false;
            let removedSegments = 0;
            for (const item of items) {
                if (item.kind === 'tag') {
                    output.push(item.line);
                } else if (item.kind === 'disc') {
                    pendingDiscontinuity = true;
                } else if (found.adBlocks.has(item.block)) {
                    // Keep state-changing tags such as #EXT-X-KEY so later segments decode as before.
                    output.push(...item.lines.slice(0, -1).filter(line => !SEGMENT_TAG.test(line)));
                    removedSegments++;
                } else {
                    if (pendingDiscontinuity && emittedSegment) output.push('#EXT-X-DISCONTINUITY');
                    pendingDiscontinuity = false;
                    output.push(...item.lines);
                    emittedSegment = true;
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
