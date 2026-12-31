// 豆瓣移动端 Rexxar 接口封装（零 node:* 依赖，兼容 Cloudflare Workers 与 Node 20+）。
import { DoubanFilter, SearchFilter } from './shared.mjs';
import { buildByteLimitedCache, combineSignal } from './http-utils.mjs';
import * as catalog from './catalog.mjs';

export const DOUBAN_BASE = 'https://m.douban.com/rexxar/api/v2';
export const DOUBAN_REFERER = 'https://m.douban.com/movie/';
export const BROWSE_KINDS = Object.freeze(['电影', '电视剧', '综艺', '动漫', '纪录片']);
export const BROWSE_SORTS = Object.freeze({ mixed: 'T', hot: 'U', new: 'R', score: 'S' });

const VARIETY_GENRES = Object.freeze(['真人秀', '脱口秀', '音乐', '歌舞']);
const ANIME_GENRES = Object.freeze([
  '喜剧', '爱情', '动作', '科幻', '悬疑', '冒险', '奇幻', '家庭', '剧情', '战争',
  '历史', '运动', '音乐', '校园', '治愈', '热血', '武侠', '古装'
]);
const DOCUMENTARY_GENRES = Object.freeze([
  '历史', '自然', '传记', '音乐', '运动', '科学', '社会', '美食', '旅行', '动物',
  '战争', '犯罪', '家庭', '艺术'
]);

export const KIND_GENRES = Object.freeze({
  电影: Object.freeze([...DoubanFilter.GENRES.movie]),
  电视剧: Object.freeze([...DoubanFilter.GENRES.tv]),
  综艺: VARIETY_GENRES,
  动漫: ANIME_GENRES,
  纪录片: DOCUMENTARY_GENRES
});

export const KIND_REGIONS = Object.freeze({
  电影: Object.freeze([...DoubanFilter.REGIONS.movie]),
  电视剧: Object.freeze([...DoubanFilter.REGIONS.tv]),
  综艺: Object.freeze([...DoubanFilter.REGIONS.tv]),
  动漫: Object.freeze([...DoubanFilter.REGIONS.tv]),
  纪录片: Object.freeze([...DoubanFilter.REGIONS.tv])
});

export const FAMILY_EXCLUDED_GENRES = Object.freeze([
  '恐怖', '惊悚', '情色', '犯罪', '同性', '黑色电影', '成人', '伦理'
]);

const EXTRA_FAMILY_BLOCKED_TITLES = Object.freeze([
  '进击的巨人', '电锯人', '东京食尸鬼', '东京喰种', '剑风传奇', '烙印战士',
  '恶魔人', '寄生兽', '死亡笔记', '杀戮都市', '寒蝉鸣泣之时', '妖精的旋律',
  '地狱乐', '哥布林杀手', '斩·赤红之瞳', '无职转生', '回复术士', '缘之空',
  '人渣的本愿', '食戟之灵', '恶魔高校', '瑞克和莫蒂', '南方公园', '马男波杰克',
  '爱，死亡和机器人', '爱死机', '黑袍纠察队', '绝命毒师', '权力的游戏',
  '鱿鱼游戏', '汉尼拔', '电锯惊魂', '招魂', '午夜凶铃', '咒怨', '大逃杀',
  '死侍', '18禁', '限制级', '血腥', '虐杀'
]);

const FAMILY_BLOCKED_KEYWORDS = Object.freeze(
  [...new Set([...catalog.BLOCKED_CATEGORIES, ...catalog.BLOCKED_TITLES, ...EXTRA_FAMILY_BLOCKED_TITLES])]
    .map(word => word.toLowerCase())
);

const DEFAULT_JSON_TTL_MS = 10 * 60 * 1000;
const DETAIL_JSON_TTL_MS = 30 * 60 * 1000;
const DOUBAN_TIMEOUT_MS = 8000;
const MAX_BROWSE_PAGES = 5;
const PLAYABLE_CONCURRENCY = 3;
const PLAYABLE_DEADLINE_MS = 6500;
const PLAYABLE_ITEM_TIMEOUT_MS = 2500;

const doubanJsonCache = buildByteLimitedCache({
  maxEntries: 200,
  maxBytes: 8 * 1024 * 1024,
  ttlMs: DEFAULT_JSON_TTL_MS
});
const doubanPosterCache = buildByteLimitedCache({
  maxEntries: 500,
  maxBytes: 512 * 1024,
  ttlMs: 60 * 60 * 1000
});

let inFlightJsonByFetcher = new WeakMap();

export function clearDoubanCache() {
  doubanJsonCache.clear();
  doubanPosterCache.clear();
  inFlightJsonByFetcher = new WeakMap();
}

export function isValidDoubanId(value) {
  return /^\d{4,12}$/.test(String(value || '').trim());
}

export function isDefaultDoubanPoster(url) {
  const raw = String(url || '').trim();
  if (!/^https?:\/\//i.test(raw)) return true;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
  } catch {
    return true;
  }
  return /(?:movie_default|subject_default|update_image|celebrity-default|personage-default|default_poster)/i.test(raw);
}

export function normalizeDoubanPosterUrl(rawUrl, width) {
  const raw = String(rawUrl || '').trim();
  if (!raw || isDefaultDoubanPoster(raw)) return null;
  const variant = Number(width) > 320 ? 'm_ratio_poster' : 's_ratio_poster';
  const signedMatch = /^https?:\/\/qnmob\d*-sign\.doubanio\.com\/view\/photo\/[^/]+\/public\/(p\d+\.[a-z0-9]+)(?:\?.*)?$/i.exec(raw);
  if (signedMatch) {
    return `https://img3.doubanio.com/view/photo/${variant}/public/${signedMatch[1]}`;
  }
  return raw.replace(
    /^(https?:\/\/img\d*\.doubanio\.com\/view\/photo\/)(?:s_ratio_poster|m_ratio_poster|l_ratio_poster|sqxs|s|m|l|large|raw)(\/public\/)/i,
    `$1${variant}$2`
  );
}

export function rememberDoubanPoster(doubanId, rawUrl) {
  const id = String(doubanId || '').trim();
  const url = String(rawUrl || '').trim();
  if (!isValidDoubanId(id) || isDefaultDoubanPoster(url)) return;
  doubanPosterCache.set(id, url, id.length + url.length * 2);
}

export function getCachedDoubanPosterUrl(doubanId) {
  const id = String(doubanId || '').trim();
  if (!isValidDoubanId(id)) return null;
  return doubanPosterCache.get(id);
}

function getInFlightJsonMap(fetchText) {
  let map = inFlightJsonByFetcher.get(fetchText);
  if (!map) {
    map = new Map();
    inFlightJsonByFetcher.set(fetchText, map);
  }
  return map;
}

function awaitSharedWithSignal(entry, url, inFlight, signal) {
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
  if (!signal) return entry.promise.finally(release);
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

export async function fetchDoubanJson(url, fetchText, signal, { timeout = DOUBAN_TIMEOUT_MS, ttlMs = DEFAULT_JSON_TTL_MS, cache = true } = {}) {
  if (cache) {
    const hit = doubanJsonCache.get(url);
    if (hit !== null) return hit;
  }

  const runFetch = async reqSignal => {
    try {
      const res = await fetchText(url, {
        timeout,
        accept: 'application/json',
        referer: DOUBAN_REFERER,
        ...(reqSignal ? { signal: reqSignal } : {})
      });
      const parsed = JSON.parse(res.body);
      if (cache && parsed !== null && typeof parsed === 'object') {
        const estimatedBytes = typeof res.body === 'string' ? res.body.length * 2 : 0;
        doubanJsonCache.set(url, parsed, estimatedBytes, ttlMs);
      }
      return parsed;
    } catch (error) {
      throw Object.assign(new Error(error?.message || '豆瓣请求失败'), {
        isDoubanError: true,
        status: error?.status
      });
    }
  };

  if (!cache) return runFetch(signal);

  const inFlight = getInFlightJsonMap(fetchText);
  let entry = inFlight.get(url);
  if (!entry) {
    const controller = new AbortController();
    entry = { controller, waiters: 0, settled: false, promise: null };
    entry.promise = runFetch(controller.signal).finally(() => {
      entry.settled = true;
      if (inFlight.get(url) === entry) inFlight.delete(url);
    });
    entry.promise.catch(() => {});
    inFlight.set(url, entry);
  }
  return awaitSharedWithSignal(entry, url, inFlight, signal);
}

function cleanText(value) {
  return String(value || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitNames(raw) {
  const cleaned = cleanText(raw).replace(/\s*\.\.\.\s*[^ ]*\s*\(voice\)/gi, '');
  if (!cleaned) return [];
  const results = [];
  const tokens = cleaned.split(/\s+/);
  for (const token of tokens) {
    const name = token.replace(/\(voice\)/gi, '').trim();
    if (!name || name === '...' || name === '…') continue;
    if (!results.includes(name)) results.push(name);
  }
  return results;
}

function extractNameList(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map(entry => cleanText(typeof entry === 'string' ? entry : entry?.name)).filter(Boolean))];
}

function extractRegionsFromPart(part) {
  return cleanText(part).split(/\s+/).filter(Boolean);
}

function extractGenresFromPart(part) {
  return cleanText(part).split(/\s+/).filter(Boolean);
}

// 兼容 5 段（年份 / 地区 / 类型 / 导演 / 演员）、4 段（无演员或无年份）与 3 段（年份 / 地区 / 类型）格式
export function parseCardSubtitle(subtitle, item = {}) {
  const parts = String(subtitle || '').split(' / ').map(part => part.trim()).filter(Boolean);
  let year = item?.year ? String(item.year).match(/^\s*(\d{4})\s*$/)?.[1] || String(item.year).match(/(?:18|19|20)\d{2}/)?.[0] || null : null;
  let cursor = 0;

  if (/^\d{4}$/.test(parts[0] || '')) {
    if (!year) year = parts[0];
    cursor = 1;
  } else if (parts[0] === '未知' || parts[0] === '年份未知') {
    cursor = 1;
  }

  const regions = extractRegionsFromPart(parts[cursor] || '');
  const genres = Array.isArray(item?.genres) && item.genres.length
    ? extractNameList(item.genres)
    : extractGenresFromPart(parts[cursor + 1] || '');
  const directors = Array.isArray(item?.directors) && item.directors.length
    ? extractNameList(item.directors)
    : splitNames(parts[cursor + 2] || '');
  const actors = Array.isArray(item?.actors) && item.actors.length
    ? extractNameList(item.actors)
    : splitNames(parts[cursor + 3] || '');

  return {
    year,
    regions,
    region: regions[0] || null,
    genres,
    directors,
    actors
  };
}

export function inferDoubanKind(item, genres = [], fallbackKind = null) {
  if (genres.includes('纪录片')) return '纪录片';
  if (genres.includes('真人秀') || genres.includes('脱口秀')) return '综艺';
  if (fallbackKind === '动漫') return '动漫';
  if (fallbackKind === '纪录片') return '纪录片';
  if (fallbackKind === '综艺') return '综艺';
  if (genres.includes('动画') && item?.type === 'tv') return '动漫';
  if (item?.type === 'tv') return '电视剧';
  return '电影';
}

// 仅取豆瓣条目自身的 description / intro，绝不使用随机短评 comment.comment
export function oneSentenceIntro(raw) {
  const cleaned = cleanText(raw);
  if (!cleaned) return null;
  const match = /^(.{1,120}?[。！？!?])/.exec(cleaned);
  if (match) return match[1].trim();
  return cleaned.length > 80 ? `${cleaned.slice(0, 80).trim()}…` : cleaned;
}

export function validApiYear(rawYear) {
  const yearNum = /^\d{4}$/.test(String(rawYear || '')) ? Number(rawYear) : 0;
  return yearNum >= 1900 && yearNum <= 2100 ? yearNum : null;
}

function buildQueryPath(path, params) {
  return `/api/v1${path}?${new URLSearchParams(
    Object.entries(params).filter(([, value]) => value !== null && value !== undefined && value !== '')
  )}`;
}

export function extractRawPosterUrl(item) {
  const candidates = [
    item?.pic?.normal,
    item?.pic?.large,
    item?.cover_url,
    typeof item?.cover === 'string' ? item.cover : item?.cover?.url
  ];
  for (const url of candidates) {
    if (url && !isDefaultDoubanPoster(url)) return String(url).trim();
  }
  return null;
}

export function normalizeDoubanItem(item, { fallbackKind = null } = {}) {
  const rawId = item?.id !== undefined && item?.id !== null ? String(item.id).trim() : '';
  const doubanId = isValidDoubanId(rawId) ? rawId : null;
  const title = cleanText(item?.title);
  const parsed = parseCardSubtitle(item?.card_subtitle, item);
  const countries = Array.isArray(item?.countries) && item.countries.length
    ? extractNameList(item.countries)
    : parsed.regions;
  const region = countries[0] || parsed.region || null;
  const rawRating = Number(item?.rating?.value);
  const rating = Number.isFinite(rawRating) && rawRating > 0 && rawRating <= 10 ? Number(rawRating.toFixed(1)) : null;
  const rawCount = Number(item?.rating?.count);
  const ratingCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.round(rawCount) : null;
  const rawPoster = extractRawPosterUrl(item);
  if (doubanId && rawPoster) {
    rememberDoubanPoster(doubanId, rawPoster);
  }
  const intro = oneSentenceIntro(item?.description || item?.intro);
  const clampedTitle = title && title.length <= 60 ? title : null;

  return {
    douban_id: doubanId,
    title,
    year: parsed.year,
    kind: inferDoubanKind(item, parsed.genres, fallbackKind),
    region,
    rating,
    rating_count: ratingCount,
    genres: parsed.genres,
    directors: parsed.directors,
    actors: parsed.actors.slice(0, 8),
    intro,
    poster_path: doubanId && rawPoster ? `/api/v1/poster?douban_id=${encodeURIComponent(doubanId)}` : null,
    play_path: clampedTitle ? buildQueryPath('/play', { title: clampedTitle, year: validApiYear(parsed.year) }) : null
  };
}

export function isFamilySafe(item) {
  const genres = Array.isArray(item?.genres) ? item.genres : [];
  if (genres.some(genre => FAMILY_EXCLUDED_GENRES.includes(genre))) {
    return false;
  }
  const haystack = `${item?.title || ''} ${item?.intro || ''}`.toLowerCase();
  if (FAMILY_BLOCKED_KEYWORDS.some(keyword => haystack.includes(keyword))) {
    return false;
  }
  return true;
}

export function splitCommaList(raw, maxItems = 10) {
  if (!raw) return [];
  const seen = new Set();
  const out = [];
  for (const part of String(raw).split(/[,，]/)) {
    const value = part.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function getAllowedGenresForKind(kind) {
  return KIND_GENRES[kind] || KIND_GENRES.电影;
}

export function getAllowedRegionsForKind(kind) {
  return KIND_REGIONS[kind] || KIND_REGIONS.电影;
}

function buildScoreRangeParam(minRating, maxRating) {
  const minVal = minRating === null || minRating === undefined ? 0 : Math.max(0, Math.min(10, Math.floor(minRating)));
  const maxVal = maxRating === null || maxRating === undefined ? 10 : Math.max(0, Math.min(10, Math.ceil(maxRating)));
  return `${minVal},${Math.max(minVal, maxVal)}`;
}

function buildBrowseUrl(params, start, count) {
  const { kind, genres, region, year, sort, minRating, maxRating, needsServerFilter } = params;
  const sortCode = BROWSE_SORTS[sort] || 'T';
  const plain = !genres.length && !region && !year && sort === 'mixed' && !needsServerFilter;

  if (plain && (kind === '电影' || kind === '电视剧' || kind === '综艺')) {
    const doubanKind = kind === '电影' ? 'movie' : 'tv';
    return DoubanFilter.buildTagUrl(doubanKind, kind === '综艺' ? '综艺' : '热门', start, count);
  }

  let endpoint = 'movie';
  const categories = {};
  const tags = [];

  if (kind === '电影') {
    endpoint = 'movie';
    if (genres.length) categories['类型'] = genres[0];
    tags.push(...genres);
  } else if (kind === '电视剧') {
    endpoint = 'tv';
    categories['形式'] = '电视剧';
    if (genres.length) categories['类型'] = genres[0];
    tags.push(genres[0] || '电视剧', ...genres.slice(1));
  } else if (kind === '综艺') {
    endpoint = 'tv';
    categories['形式'] = '综艺';
    if (genres.length) categories['类型'] = genres[0];
    tags.push(genres[0] || '综艺', ...genres.slice(1));
  } else if (kind === '动漫') {
    endpoint = 'tv';
    categories['形式'] = '电视剧';
    categories['类型'] = '动画';
    tags.push('电视剧', '动画', ...genres);
  } else if (kind === '纪录片') {
    endpoint = 'movie';
    categories['类型'] = '纪录片';
    tags.push('纪录片', ...genres);
  }

  if (region) {
    categories['地区'] = region;
    tags.push(region);
  }
  if (year) {
    tags.push(year);
  }

  const dedupedTags = [...new Set(tags.filter(Boolean))];
  const query = new URLSearchParams({
    refresh: '0',
    start: String(start),
    count: String(count),
    selected_categories: JSON.stringify(categories),
    uncollect: 'false',
    score_range: buildScoreRangeParam(minRating, maxRating),
    tags: dedupedTags.join(','),
    sort: sortCode
  });
  return `${DOUBAN_BASE}/${endpoint}/recommend?${query}`;
}

function matchesBrowseFilters(item, { genres, excludeGenres, minRating, maxRating, family }) {
  if (minRating !== null || maxRating !== null) {
    if (item.rating === null) return false;
    if (minRating !== null && item.rating < minRating) return false;
    if (maxRating !== null && item.rating > maxRating) return false;
  }
  if (genres.length) {
    // 豆瓣 recommend 有时在 card_subtitle 中省略类型；仅当确实返回了 genres 字段时做严格 AND 过滤
    if (item.genres.length > 0 && !genres.every(g => item.genres.includes(g))) {
      return false;
    }
  }
  if (excludeGenres.length) {
    if (excludeGenres.some(g => item.genres.includes(g))) {
      return false;
    }
  }
  if (family && !isFamilySafe(item)) {
    return false;
  }
  return true;
}

async function isTitlePlayable(item, fetchText, outerSignal, deadlineMs) {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0 || outerSignal?.aborted) return null;
  const timeout = Math.min(PLAYABLE_ITEM_TIMEOUT_MS, remaining);
  const { signal, cleanup } = combineSignal(timeout, outerSignal);
  try {
    const titleNorm = catalog.normalizeTitle(item.title);
    if (!titleNorm) return false;
    const itemYear = validApiYear(item.year);
    const groups = await catalog.searchTitles(item.title, fetchText, signal, {
      year: itemYear,
      yearSlack: 1
    });
    if (!groups.length) return false;
    return groups.some(group => {
      const nameOk = group.some(entry => {
        const entryNorm = catalog.normalizeTitle(entry.vod_name);
        return (
          entryNorm === titleNorm ||
          entryNorm === `${titleNorm}第一季` ||
          String(entry.vod_sub || '').split(/[,，/]/).some(sub => catalog.normalizeTitle(sub) === titleNorm)
        );
      });
      if (!nameOk) return false;
      if (!itemYear) return true;
      return group.some(entry => {
        const entryYear = Number(SearchFilter.yearOf(entry));
        return !entryYear || Math.abs(entryYear - itemYear) <= 1;
      });
    });
  } catch {
    if (Date.now() >= deadlineMs || outerSignal?.aborted) return null;
    return false;
  } finally {
    cleanup();
  }
}

async function filterPlayableWithBudget(candidates, neededCount, fetchText, outerSignal, deadlineMs) {
  const accepted = [];
  let cursor = 0;
  let partial = false;
  let stop = false;

  const worker = async () => {
    while (!stop && cursor < candidates.length) {
      if (Date.now() >= deadlineMs || outerSignal?.aborted) {
        partial = true;
        stop = true;
        break;
      }
      const index = cursor++;
      const item = candidates[index];
      const ok = await isTitlePlayable(item, fetchText, outerSignal, deadlineMs);
      if (ok === null) {
        partial = true;
        stop = true;
        break;
      }
      if (ok) {
        accepted.push({ index, item });
        if (accepted.length >= neededCount) {
          stop = true;
          break;
        }
      }
    }
  };

  const count = Math.min(PLAYABLE_CONCURRENCY, candidates.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  accepted.sort((a, b) => a.index - b.index);
  return { items: accepted.map(entry => entry.item), partial };
}

export async function browseDouban(params, { fetchText, signal } = {}) {
  const minRating = params.min_rating ?? null;
  const maxRating = params.max_rating ?? null;
  const genres = splitCommaList(params.genre, 5);
  const excludeGenres = splitCommaList(params.exclude_genre, 10);
  const family = params.family === '1';
  const playable = params.playable === '1';
  const needsServerFilter = (
    minRating !== null ||
    maxRating !== null ||
    genres.length > 1 ||
    excludeGenres.length > 0 ||
    family ||
    playable
  );

  const filterState = {
    kind: params.kind,
    genres,
    region: params.region || '',
    year: params.year || '',
    sort: params.sort || 'mixed',
    minRating,
    maxRating,
    excludeGenres,
    family,
    needsServerFilter
  };

  if (!needsServerFilter) {
    const start = (params.page - 1) * params.limit;
    const url = buildBrowseUrl(filterState, start, params.limit);
    const json = await fetchDoubanJson(url, fetchText, signal);
    const items = Array.isArray(json?.items) ? json.items : [];
    const total = Number(json?.total) || 0;
    const results = items
      .filter(item => (item?.type === 'movie' || item?.type === 'tv') && item?.title && item?.id)
      .map(item => normalizeDoubanItem(item, { fallbackKind: params.kind }));
    return {
      kind: params.kind,
      page: params.page,
      has_more: items.length > 0 && start + items.length < total,
      results
    };
  }

  const pageSize = DoubanFilter.PAGE_SIZE; // 24
  const offset = (params.page - 1) * params.limit;
  const targetCount = offset + params.limit + 1;
  const deadlineMs = Date.now() + PLAYABLE_DEADLINE_MS;
  const seenIds = new Set();
  const matched = [];
  let rawStart = 0;
  let exhausted = false;
  let partial = false;

  for (let i = 0; i < MAX_BROWSE_PAGES; i++) {
    if (signal?.aborted) break;
    if (playable && Date.now() >= deadlineMs) {
      partial = true;
      break;
    }
    const url = buildBrowseUrl(filterState, rawStart, pageSize);
    const json = await fetchDoubanJson(url, fetchText, signal);
    const rawItems = Array.isArray(json?.items) ? json.items : [];
    const total = Number(json?.total) || 0;

    const batch = [];
    for (const raw of rawItems) {
      if ((raw?.type !== 'movie' && raw?.type !== 'tv') || !raw?.title || !raw?.id) continue;
      const key = String(raw.id);
      if (seenIds.has(key)) continue;
      seenIds.add(key);
      const normalized = normalizeDoubanItem(raw, { fallbackKind: params.kind });
      if (matchesBrowseFilters(normalized, filterState)) {
        batch.push(normalized);
      }
    }

    if (playable && batch.length) {
      const remainingNeed = targetCount - matched.length;
      const checked = await filterPlayableWithBudget(batch, remainingNeed, fetchText, signal, deadlineMs);
      matched.push(...checked.items);
      if (checked.partial) partial = true;
    } else {
      matched.push(...batch);
    }

    rawStart += rawItems.length;
    if (rawItems.length === 0 || (total > 0 && rawStart >= total)) {
      exhausted = true;
      break;
    }
    if (matched.length >= targetCount || partial) {
      break;
    }
  }

  const pageSlice = matched.slice(offset, offset + params.limit);
  const hasMore = matched.length > offset + params.limit || (!exhausted && partial);
  return {
    kind: params.kind,
    page: params.page,
    has_more: hasMore,
    ...(playable ? { partial } : {}),
    results: pageSlice
  };
}

export async function fetchDoubanSubjectDetail(doubanId, fetchText, signal) {
  const id = String(doubanId || '').trim();
  if (!isValidDoubanId(id)) return null;
  const url = `${DOUBAN_BASE}/movie/${encodeURIComponent(id)}`;
  const data = await fetchDoubanJson(url, fetchText, signal, { ttlMs: DETAIL_JSON_TTL_MS });
  const rawPoster = extractRawPosterUrl(data);
  if (rawPoster) rememberDoubanPoster(id, rawPoster);
  return data;
}

function isCompatibleType(candType, kind) {
  if (!kind) return true;
  if (kind === '电影') return candType === 'movie';
  if (kind === '剧集' || kind === '电视剧' || kind === '综艺') return candType === 'tv';
  return candType === 'movie' || candType === 'tv';
}

function hasExplicitSeason(title) {
  return /第\s*[\d零一二三四五六七八九十]+\s*[季部]/.test(String(title || '').normalize('NFKC'));
}

export async function resolveDoubanSubjectByTitleYear(title, year, kind, fetchText, signal) {
  const cleanTitle = cleanText(title);
  const wanted = catalog.normalizeTitle(cleanTitle);
  if (!wanted) return null;

  const url = `${DOUBAN_BASE}/search/movie?${new URLSearchParams({ q: cleanTitle, start: '0', count: '10' })}`;
  let data;
  try {
    data = await fetchDoubanJson(url, fetchText, signal, { timeout: 4000 });
  } catch {
    return null;
  }

  const items = Array.isArray(data?.items) ? data.items : [];
  const wantedYear = validApiYear(year);
  const hasSeason = hasExplicitSeason(cleanTitle);
  const matches = [];
  const seenIds = new Set();

  for (const entry of items) {
    const target = entry?.target || entry;
    const type = target?.type || entry?.target_type;
    if (type !== 'movie' && type !== 'tv') continue;
    const id = String(target?.id || '').trim();
    if (!isValidDoubanId(id) || seenIds.has(id)) continue;
    if (!isCompatibleType(type, kind)) continue;

    const candTitle = cleanText(target?.title);
    const candNorm = catalog.normalizeTitle(candTitle);
    const titleMatched = (
      candNorm === wanted ||
      (!hasSeason && (candNorm === `${wanted}第一季` || candNorm.replace(/第一季$/, '') === wanted))
    );
    if (!titleMatched) continue;

    const parsed = parseCardSubtitle(target?.card_subtitle, target);
    const candYear = validApiYear(parsed.year);
    if (wantedYear) {
      if (!candYear || Math.abs(candYear - wantedYear) > 1) continue;
    }

    const posterUrl = extractRawPosterUrl(target);
    if (posterUrl) rememberDoubanPoster(id, posterUrl);
    seenIds.add(id);
    matches.push({
      douban_id: id,
      title: candTitle,
      year: parsed.year,
      type,
      yearDiff: wantedYear && candYear ? Math.abs(candYear - wantedYear) : 0,
      posterUrl
    });
  }

  if (!matches.length) return null;
  if (wantedYear) {
    const exact = matches.filter(item => item.yearDiff === 0);
    const pool = exact.length ? exact : matches;
    if (pool.length === 1) {
      const { yearDiff: _diff, ...chosen } = pool[0];
      return chosen;
    }
    return null;
  }
  if (matches.length === 1) {
    const { yearDiff: _diff, ...chosen } = matches[0];
    return chosen;
  }
  return null;
}
