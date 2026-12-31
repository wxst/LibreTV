// 找片：查资源站、合并同一部片、解析分集。
import { SITES, SearchFilter } from './shared.mjs';

// 与网页默认勾选的资源站一致（js/config.js 的 DEFAULT_SELECTED_APIS，有测试保证同步）
export const DEFAULT_SOURCES = ['ysgc', 'ffzy', 'bfzy', 'jszy', 'wujin'];
// 默认源都没有时再查的源：同一家的镜像只取一个
export const FALLBACK_SOURCES = (() => {
  const seen = new Set(DEFAULT_SOURCES.map(code => SITES[code].family).filter(Boolean));
  return Object.keys(SITES).filter(code => {
    if (DEFAULT_SOURCES.includes(code)) return false;
    const { family } = SITES[code];
    if (family && seen.has(family)) return false;
    if (family) seen.add(family);
    return true;
  });
})();

// 实际使用的资源站：独立部署时换成探测到的那些（见 probeSourceTiers）
let sources = { first: DEFAULT_SOURCES, then: FALLBACK_SOURCES };
export const useSources = (first, then = []) => { sources = { first, then }; };

const SOURCE_TIMEOUT = 6000;
const GRACE = 1500; // 已经有源找到完全同名的片后，最多再等其他源这么久
const CACHE_TTL = 5 * 60 * 1000;
const CACHE_LIMIT = 60;
const CACHE_MAX_BYTES = 16 * 1024 * 1024;
// 与网页的成人内容过滤一致（js/app.js 的 YELLOW_* 关键词，有测试保证同步）
export const BLOCKED_CATEGORIES = [
    '伦理', '福利', '里番', '写真', '情色', '成人', '色情', '同性', '国产传媒', '网红主播', '美女主播',
    '主播', '国产自拍', '无码', '有码', '制服诱惑', '萝莉少女', '黑丝诱惑', '门事件', '抖阴', '麻豆',
    'swag', 'cosplay', '热舞', '女优', '丝袜', '自拍', '偷拍', '三级', '理论片'
];
export const BLOCKED_TITLES = [
    '无码', '有码', '女优', '做爱', '性交', '口交', '约炮', '自慰', '裸聊', '爆乳', '巨乳', '麻豆',
    '抖阴', '国产自拍', '无码流出', '色情片', '情色片', '福利视频', '福利片', '伦理片', '三级片', '美女主播', '私拍'
];

const CN = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
// 语音识别常把「第二季」写成「第2季」，空格也时有时无；统一后再比较
export const normalizeTitle = value => String(value || '').normalize('NFKC').toLowerCase()
  .replace(/第\s*(\d+)\s*([季部])/g, (all, n, unit) => CN[Number(n)] ? `第${CN[Number(n)]}${unit}` : `第${n}${unit}`)
  .replace(/[\s:·\-—_,，.。!！?？、'"“”‘’《》()\[\]【】]+/g, '');

const text = value => String(value || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const people = value => text(value).split(/[,，/、|]+/).map(name => name.trim()).filter(Boolean);

export function parseId(id) {
  const match = /^([a-z0-9]+):([\w-]{1,40})$/i.exec(String(id || ''));
  return match && Object.hasOwn(SITES, match[1]) ? { source: match[1], vodId: match[2] } : null;
}
export const idOf = item => `${item.source}:${item.vod_id}`;

const PLAYLIST = /^https?:\/\/.+\.m3u8(\?.*)?$/i;
const MEDIA = /^https?:\/\/.+\.(mp4|webm|mov|m4v)(\?.*)?$/i;

// [{ name, url }]；一部片常有好几组地址，取第一组能直接播放的（m3u8 优先于整文件）
export function episodesOf(item) {
  const groups = String(item?.vod_play_url || '').split('$$$').map(group => group.split('#').map(entry => {
    const cut = entry.indexOf('$');
    return { name: cut >= 0 ? entry.slice(0, cut).trim() : '', url: (cut >= 0 ? entry.slice(cut + 1) : entry).trim() };
  }));
  for (const pattern of [PLAYLIST, MEDIA]) {
    for (const group of groups) {
      const playable = group.filter(entry => pattern.test(entry.url));
      if (playable.length) return playable;
    }
  }
  return [];
}

export function episodeNumber(name) {
  const value = String(name || '').normalize('NFKC');
  const match = /第\s*(\d+)/.exec(value) || /^\D*(\d+)\D*$/.exec(value);
  return match ? Number(match[1]) : null;
}

// 返回下标，找不到返回 -1。各资源站的分集命名不同（"01"、"第1集"、"第5期上"、"20261112"）
export function findEpisode(episodes, wanted) {
  if (!episodes.length) return -1;
  const value = String(wanted ?? '').normalize('NFKC').trim();
  if (!value) return 0;
  if (value === 'latest') return episodes.length - 1;
  const key = name => String(name).normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  const exact = episodes.findIndex(entry => key(entry.name) === key(value));
  if (exact >= 0) return exact;
  const number = episodeNumber(value);
  if (number === null) return -1;
  const numbers = episodes.map(entry => episodeNumber(entry.name));
  const found = numbers.indexOf(number);
  if (found >= 0) return found;
  // 名字里是正常集数却没有这一集：确实没有。名字是日期、画质之类时才按顺序数
  const numbered = numbers.filter(n => n !== null && n < 2000).length > episodes.length / 2 && episodes.length > 1;
  if (numbered || number > 2000) return -1;
  return number >= 1 && number <= episodes.length ? number - 1 : -1;
}

const blocked = item => {
  const category = String(item.type_name || '').toLowerCase().replace(/\s+/g, '');
  const title = `${item.vod_name || ''} ${item.vod_sub || ''}`.toLowerCase();
  return BLOCKED_CATEGORIES.some(word => category.includes(word)) || BLOCKED_TITLES.some(word => title.includes(word));
};
const notFeature = item => /解说|预告|花絮/.test(item.type_name || '');

function buildByteLimitedCache({ maxEntries, maxBytes, ttlMs }) {
  const entries = new Map();
  let totalBytes = 0;

  const remove = key => {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    totalBytes = Math.max(0, totalBytes - entry.bytes);
  };

  const pruneExpired = now => {
    for (const [key, entry] of entries) {
      if (entry.expires <= now) remove(key);
    }
  };

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      if (entry.expires <= Date.now()) {
        remove(key);
        return null;
      }
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key, value, bytes) {
      if (!Number.isFinite(bytes) || bytes < 0 || bytes > maxBytes) return;
      const now = Date.now();
      pruneExpired(now);
      remove(key);
      while (entries.size >= maxEntries || (entries.size > 0 && totalBytes + bytes > maxBytes)) {
        remove(entries.keys().next().value);
      }
      if (totalBytes + bytes > maxBytes) return;
      entries.set(key, { value, bytes, expires: now + ttlMs });
      totalBytes += bytes;
    },
    find(predicate) {
      const now = Date.now();
      for (const [key, entry] of entries) {
        if (entry.expires <= now) {
          remove(key);
          continue;
        }
        const matched = predicate(entry.value, key);
        if (matched) return matched;
      }
      return null;
    },
    clear() {
      entries.clear();
      totalBytes = 0;
    }
  };
}

const cache = buildByteLimitedCache({ maxEntries: CACHE_LIMIT, maxBytes: CACHE_MAX_BYTES, ttlMs: CACHE_TTL });
let inFlightByFetcher = new WeakMap();
export const clearCache = () => {
  cache.clear();
  inFlightByFetcher = new WeakMap();
};

function getInFlightMap(fetchText) {
  let map = inFlightByFetcher.get(fetchText);
  if (!map) {
    map = new Map();
    inFlightByFetcher.set(fetchText, map);
  }
  return map;
}

function awaitWithSignal(entry, url, inFlight, signal) {
  entry.waiters++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    entry.waiters--;
    if (entry.waiters <= 0 && !entry.settled) {
      entry.controller.abort();
      if (inFlight.get(url) === entry) inFlight.delete(url);
    }
  };
  if (!signal) {
    return entry.promise.finally(release);
  }
  if (signal.aborted) {
    release();
    return Promise.reject(signal.reason || new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      release();
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        release();
        resolve(value);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        release();
        reject(err);
      }
    );
  });
}

async function fetchSourceList(url, source, fetchText, signal, { writeCache = true } = {}) {
  const { body } = await fetchText(url, { timeout: SOURCE_TIMEOUT, accept: 'application/json', signal });
  const data = JSON.parse(body);
  if (!Array.isArray(data?.list)) throw new Error('资源站返回的数据格式无效');
  const list = data.list.filter(item => item?.vod_id && !blocked(item)).map(item => ({ ...item, source }));
  // 不缓存空结果 []，避免上游瞬时抖动把「暂无结果」缓存 5 分钟；探活（writeCache: false）不污染用户 LRU 缓存
  if (writeCache && list.length > 0) {
    const estimatedBytes = typeof body === 'string' ? body.length * 2 : 0;
    cache.set(url, list, estimatedBytes);
  }
  return list;
}

export async function querySource(source, params, fetchText, signal, { bypassCache = false, writeCache = !bypassCache } = {}) {
  const url = `${SITES[source].api}?${new URLSearchParams({ ac: 'videolist', ...params })}`;
  if (bypassCache) {
    return fetchSourceList(url, source, fetchText, signal, { writeCache });
  }
  const hit = cache.get(url);
  if (hit) return hit;
  if (!writeCache) {
    return fetchSourceList(url, source, fetchText, signal, { writeCache: false });
  }

  const inFlight = getInFlightMap(fetchText);
  let entry = inFlight.get(url);
  if (!entry) {
    const controller = new AbortController();
    entry = { controller, waiters: 0, settled: false, promise: null };
    entry.promise = fetchSourceList(url, source, fetchText, controller.signal, { writeCache: true }).finally(() => {
      entry.settled = true;
      if (inFlight.get(url) === entry) inFlight.delete(url);
    });
    // 若所有等待者提前取消，仍需吞掉共享 Promise 随后可能触发的 rejection，避免 Node 报 unhandledRejection
    entry.promise.catch(() => {});
    inFlight.set(url, entry);
  }
  return awaitWithSignal(entry, url, inFlight, signal);
}

// 哪些资源站能连上，取决于服务器在哪里。按实测耗时从快到慢排，
// 每一家先放最快的一个进 first，同一家的其余镜像放进 then 当备用线路。
export async function probeSourceTiers(fetchText, signal, { bypassCache = true, writeCache = !bypassCache } = {}) {
  const usable = [];
  await Promise.all(Object.keys(SITES).map(async source => {
    if (signal?.aborted) return;
    const started = performance.now();
    try {
      if ((await querySource(source, { wd: '庆余年' }, fetchText, signal, { bypassCache, writeCache })).length) {
        usable.push({ source, ms: performance.now() - started });
      }
    } catch { /* 连不上就不用 */ }
  }));
  usable.sort((a, b) => a.ms - b.ms || a.source.localeCompare(b.source));
  const seen = new Set();
  const first = [];
  const then = [];
  for (const { source } of usable) {
    const family = SITES[source].family || source;
    if (!seen.has(family)) {
      seen.add(family);
      first.push(source);
    } else {
      then.push(source);
    }
  }
  return { first, then };
}

export function getCachedItem(id) {
  const parsed = parseId(id);
  if (!parsed) return null;
  const { source, vodId } = parsed;
  const url = `${SITES[source].api}?${new URLSearchParams({ ac: 'videolist', ids: vodId })}`;
  const direct = cache.get(url);
  if (direct) {
    const hit = direct.find(item => String(item.vod_id) === vodId);
    if (hit) return hit;
  }
  const prefix = `${SITES[source].api}?`;
  return cache.find((list, key) => {
    if (!key.startsWith(prefix) || !Array.isArray(list)) return null;
    return list.find(item => item?.source === source && String(item.vod_id) === vodId) || null;
  });
}

export async function getItem(id, fetchText, signal) {
  const { source, vodId } = parseId(id);
  const list = await querySource(source, { ids: vodId }, fetchText, signal);
  return list.find(item => String(item.vod_id) === vodId) || null;
}

// 去掉「第X季」再搜：资源站的写法是「庆余年第二季」还是「庆余年 第二季」不一定
const searchTerm = title => String(title).normalize('NFKC').replace(/\s*第\s*[\d零一二三四五六七八九十]+\s*[季部].*$/, '').trim() || String(title).trim();

async function queryAll(codes, title, fetchText, outerSignal) {
  const wanted = normalizeTitle(title);
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(outerSignal.reason);
  if (outerSignal) {
    if (outerSignal.aborted) onOuterAbort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const items = [];
  let failed = 0;
  let finish;
  const early = new Promise(resolve => { finish = resolve; });
  let timer = null;
  const jobs = codes.map(async source => {
    try {
      const list = (await querySource(source, { wd: searchTerm(title) }, fetchText, controller.signal)).filter(item => !notFeature(item));
      if (!controller.signal.aborted) items.push(...list);
      if (!timer && !controller.signal.aborted && list.some(item => episodesOf(item).length > 0 && normalizeTitle(item.vod_name) === wanted)) {
        timer = setTimeout(() => {
          controller.abort();
          finish();
        }, GRACE);
      }
    } catch {
      if (!controller.signal.aborted) failed++;
    }
  });
  try {
    await Promise.race([Promise.all(jobs), early]);
  } finally {
    clearTimeout(timer);
    controller.abort();
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
  return { items: [...items], failed };
}

function matchesSearchCriteria(groups, { kind = null, year = null, yearSlack = 0, excluded = null, hasCandidate = null } = {}) {
  const excludedSet = excluded instanceof Set
    ? excluded
    : (Array.isArray(excluded) ? new Set(excluded) : null);

  let candidates = groups.map(group => ({ group, info: summarize(group) }));
  if (kind) {
    candidates = candidates.filter(({ info }) => info.kind === kind);
  }
  if (year) {
    const within = slack => candidates.filter(({ group }) => group.some(item => {
      const itemYear = Number(SearchFilter.yearOf(item));
      return itemYear && Math.abs(itemYear - year) <= slack;
    }));
    const same = within(0);
    candidates = same.length || !yearSlack ? same : within(yearSlack);
  }
  if (excludedSet && excludedSet.size > 0) {
    candidates = candidates.filter(({ group }) => group.some(item => !excludedSet.has(idOf(item))));
  }
  if (!candidates.length) return false;
  if (typeof hasCandidate === 'function') {
    return Boolean(hasCandidate(groups));
  }
  return true;
}

// 返回合并后的片目。所有源都连不上时抛错，和「没有这部片」区分开
export async function searchTitles(title, fetchText, signal, options = {}) {
  const query = normalizeTitle(title);
  if (!query) return [];
  const snapshot = { first: [...sources.first], then: [...sources.then] };
  const relevantPlayable = items => items.filter(item =>
    episodesOf(item).length > 0 &&
    [item.vod_name, item.vod_sub].some(name => normalizeTitle(name).includes(query))
  );
  const buildGroups = items => SearchFilter.apply(groupItems(items, snapshot), title).map(entry => entry.group);

  const firstRes = await queryAll(snapshot.first, title, fetchText, signal);
  const firstFound = relevantPlayable(firstRes.items);
  let groups = buildGroups(firstFound);

  const hasUsable = groups.length > 0 && matchesSearchCriteria(groups, options);
  if (!hasUsable && !signal?.aborted) {
    const more = snapshot.then.length > 0
      ? await queryAll(snapshot.then, title, fetchText, signal)
      : { items: [], failed: 0 };
    const combined = [...firstFound, ...relevantPlayable(more.items)];
    groups = buildGroups(combined);
    const totalSources = snapshot.first.length + snapshot.then.length;
    if (!groups.length && totalSources > 0 && firstRes.failed + more.failed === totalSources) {
      throw Object.assign(new Error('所有资源站都没有响应'), { code: 'upstream_unavailable' });
    }
  }
  return groups;
}

const kindFamily = item => {
  const kind = SearchFilter.kindOf(item);
  return kind === '电影' ? 'movie' : ['剧集', '短剧', '综艺'].includes(kind) ? 'tv' : '';
};
// 同名、年份相差不超过 1 年（各站登记的年份常差一年）、且不是一边电影一边剧集，算同一部
function sameTitle(a, b) {
  if (normalizeTitle(a.vod_name) !== normalizeTitle(b.vod_name)) return false;
  const years = [Number(SearchFilter.yearOf(a)), Number(SearchFilter.yearOf(b))];
  if (years[0] && years[1] && Math.abs(years[0] - years[1]) > 1) return false;
  const kinds = [kindFamily(a), kindFamily(b)];
  return !kinds[0] || !kinds[1] || kinds[0] === kinds[1];
}

export function groupItems(items, sourceOrder = sources) {
  const groups = [];
  const all = [...sourceOrder.first, ...sourceOrder.then];
  const rank = item => { const i = all.indexOf(item.source); return i < 0 ? all.length : i; };
  // 信息全的排前面做代表，避免缺年份的条目把两部不同的片粘在一起
  const score = item => (SearchFilter.yearOf(item) ? 0 : 2) + (kindFamily(item) ? 0 : 1);
  for (const item of [...items].sort((a, b) => score(a) - score(b) || rank(a) - rank(b))) {
    if (!episodesOf(item).length) continue;
    const group = groups.find(list => sameTitle(list[0], item));
    if (group) group.push(item);
    else groups.push([item]);
  }
  return groups;
}

export function summarize(group) {
  const first = group[0];
  const longest = group.reduce((best, item) => episodesOf(item).length > episodesOf(best).length ? item : best, first);
  const rating = Math.max(0, ...group.map(SearchFilter.ratingOf));
  return {
    id: idOf(first),
    title: text(first.vod_name),
    year: SearchFilter.yearOf(first) || null,
    kind: SearchFilter.kindOf(first),
    region: group.map(SearchFilter.regionOf).find(Boolean) || null,
    rating: rating || null,
    episode_count: episodesOf(longest).length,
    status: text(longest.vod_remarks) || null,
    source_ids: group.map(idOf)
  };
}

export function describeItem(item) {
  const { source_ids, ...base } = summarize([item]);
  const summary = text(item.vod_content || item.vod_blurb);
  return {
    ...base,
    source: SITES[item.source].name,
    genres: [...new Set(people(item.vod_class || item.type_name))],
    directors: people(item.vod_director),
    actors: people(item.vod_actor).slice(0, 12),
    summary: summary.length > 500 ? `${summary.slice(0, 500)}…` : summary,
    episodes: episodesOf(item).map((entry, index) => ({ index: index + 1, name: entry.name || `第${index + 1}集` }))
  };
}
