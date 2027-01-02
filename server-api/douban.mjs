// 豆瓣移动端 Rexxar 接口封装（零 node:* 依赖，兼容 Cloudflare Workers 与 Node 20+）。
import { DoubanFilter, SearchFilter } from './shared.mjs';
import {
  buildByteLimitedCache,
  buildQueryPath,
  cleanText,
  combineSignal,
  createAbortError,
  createInFlightCoalescer
} from './http-utils.mjs';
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

// 豆瓣 recommend 中作为社区 tags 检索但不会出现在官方 item.genres 字段的类型，
// 已随 tags 下发上游，不应在客户端 matchesBrowseFilters 中用 item.genres.includes(g) 误杀
export const TAG_ONLY_GENRES = Object.freeze(new Set([
  '校园', '治愈', '热血',
  '自然', '科学', '社会', '美食', '旅行', '动物', '艺术'
]));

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
  纪录片: Object.freeze([...DoubanFilter.REGIONS.movie])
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
const SUGGEST_TIMEOUT_MS = 1500;
const MAX_BROWSE_PAGES = 5;
const SINGLE_FRACTIONAL_SCORE_WINDOW_PAGES = 4;
const MAX_CHART_PAGES = 4;
const PLAYABLE_CONCURRENCY = 3;
const PLAYABLE_DEADLINE_MS = 6500;
const PLAYABLE_ITEM_TIMEOUT_MS = 2500;

export const CHARTS = Object.freeze([
  Object.freeze({ name: 'top250', title: '豆瓣电影 Top250', kind: '电影', collection: 'movie_top250', description: '豆瓣历年高分经典电影 Top250' }),
  Object.freeze({ name: 'showing', title: '正在热映', kind: '电影', collection: 'movie_showing', description: '当前院线正在上映电影' }),
  Object.freeze({ name: 'hot_movies', title: '实时热门电影', kind: '电影', collection: 'movie_real_time_hotest', description: '豆瓣实时热门电影榜' }),
  Object.freeze({ name: 'weekly_movies', title: '一周口碑电影榜', kind: '电影', collection: 'movie_weekly_best', description: '每周豆瓣高口碑电影榜' }),
  Object.freeze({ name: 'hot_tv', title: '近期热门剧集', kind: '电视剧', collection: 'tv_hot', description: '豆瓣近期热门电视剧集' }),
  Object.freeze({ name: 'realtime_tv', title: '实时热门电视', kind: '电视剧', collection: 'tv_real_time_hotest', description: '豆瓣实时热门剧集榜' }),
  Object.freeze({ name: 'weekly_chinese_tv', title: '华语口碑剧集榜', kind: '电视剧', collection: 'tv_chinese_best_weekly', description: '每周华语高口碑剧集榜' }),
  Object.freeze({ name: 'weekly_global_tv', title: '全球口碑剧集榜', kind: '电视剧', collection: 'tv_global_best_weekly', description: '每周全球高口碑剧集榜' }),
  Object.freeze({ name: 'hot_variety', title: '热门综艺', kind: '综艺', collection: 'tv_variety_show', description: '豆瓣近期热门综艺节目' }),
  Object.freeze({ name: 'hot_anime', title: '热门动画', kind: '动漫', collection: 'tv_animation', description: '豆瓣近期热门动画剧集' }),
  Object.freeze({ name: 'hot_documentary', title: '热门纪录片', kind: '纪录片', collection: 'tv_documentary', description: '豆瓣近期热门纪录片' })
]);

export const CHART_NAMES = Object.freeze(CHARTS.map(chart => chart.name));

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
const doubanPersonNameCache = buildByteLimitedCache({
  maxEntries: 500,
  maxBytes: 256 * 1024,
  ttlMs: 60 * 60 * 1000
});

const inFlightJson = createInFlightCoalescer();

export function clearDoubanCache() {
  doubanJsonCache.clear();
  doubanPosterCache.clear();
  doubanPersonNameCache.clear();
  inFlightJson.clear();
}

function rememberDoubanPersonName(personId, personName) {
  const id = String(personId || '').trim();
  const name = cleanText(personName);
  if (!isValidDoubanId(id) || !name) return;
  doubanPersonNameCache.set(id, name, id.length + name.length * 2);
}

function getCachedDoubanPersonName(personId) {
  const id = String(personId || '').trim();
  if (!isValidDoubanId(id)) return null;
  return doubanPersonNameCache.get(id);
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

function getDoubanErrorBody(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const { code } = parsed;
  const hasNonZeroCode = (typeof code === 'number' && Number.isFinite(code) && code !== 0)
    || (typeof code === 'string' && code.trim() !== '' && code.trim() !== '0');
  if (!hasNonZeroCode) return null;
  const message = cleanText(parsed.localized_message || parsed.msg);
  if (!message) return null;
  return { code, message };
}

function isEmptyDoubanPayload(parsed) {
  if (Array.isArray(parsed)) return parsed.length === 0;
  if (!parsed || typeof parsed !== 'object') return true;
  const listKeys = ['items', 'subject_collection_items', 'works'];
  const presentListKeys = listKeys.filter(key => Array.isArray(parsed[key]));
  if (presentListKeys.length > 0) {
    return presentListKeys.every(key => parsed[key].length === 0);
  }
  return Object.keys(parsed).length === 0;
}

export async function fetchDoubanJson(url, fetchText, signal, { timeout = DOUBAN_TIMEOUT_MS, ttlMs = DEFAULT_JSON_TTL_MS, cache = true } = {}) {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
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
      const errBody = getDoubanErrorBody(parsed);
      if (errBody) {
        throw Object.assign(new Error(`豆瓣返回错误 (${errBody.code}): ${errBody.message}`), {
          isDoubanError: true,
          doubanCode: errBody.code
        });
      }
      if (cache && parsed !== null && typeof parsed === 'object' && !isEmptyDoubanPayload(parsed)) {
        const estimatedBytes = typeof res.body === 'string' ? res.body.length * 2 : 0;
        doubanJsonCache.set(url, parsed, estimatedBytes, ttlMs);
      }
      return parsed;
    } catch (error) {
      if (error?.isDoubanError) throw error;
      throw Object.assign(new Error(error?.message || '豆瓣请求失败'), {
        isDoubanError: true,
        status: error?.status
      });
    }
  };

  if (!cache) return runFetch(signal);

  return inFlightJson.run(fetchText, url, reqSignal => runFetch(reqSignal), signal);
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

function buildBrowseUrl(params, start, count, { scoreRangeOverride = null, sortOverride = null } = {}) {
  const { kind, genres, region, year, sort, minRating, maxRating, needsServerFilter } = params;
  const sortCode = BROWSE_SORTS[sortOverride || sort] || 'T';
  const plain = !genres.length && !region && !year && sort === 'mixed' && !needsServerFilter && !scoreRangeOverride && !sortOverride;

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
    score_range: scoreRangeOverride || buildScoreRangeParam(minRating, maxRating),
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
    // 豆瓣 recommend 有时在 card_subtitle 中省略类型；且社区标签型 genre（校园/治愈/热血/自然/科学等）
    // 已随上游 tags 下发，不会出现在官方 item.genres 中，因此仅对官方标准 genre 执行严格 AND 校验
    const officialGenres = genres.filter(g => !TAG_ONLY_GENRES.has(g));
    if (officialGenres.length > 0 && item.genres.length > 0 && !officialGenres.every(g => item.genres.includes(g))) {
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

async function isTitlePlayable(item, fetchText, outerSignal, taskSignal, deadlineMs) {
  if (outerSignal?.aborted) return 'aborted';
  if (taskSignal?.aborted) return 'cancelled';
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return 'aborted';
  const timeout = Math.min(PLAYABLE_ITEM_TIMEOUT_MS, remaining);
  const { signal: parentSignal, cleanup: cleanupParent } = combineSignal(outerSignal, taskSignal);
  const { signal, cleanup: cleanupTimeout } = combineSignal(timeout, parentSignal);
  try {
    const titleNorm = catalog.normalizeTitle(item.title);
    if (!titleNorm) return 'unplayable';
    const itemYear = validApiYear(item.year);
    const groups = await catalog.searchTitles(item.title, fetchText, signal, {
      year: itemYear,
      yearSlack: 1,
      graceMs: 0
    });
    if (outerSignal?.aborted) return 'aborted';
    if (!groups.length) {
      if (taskSignal?.aborted) return 'cancelled';
      if (Date.now() >= deadlineMs) return 'aborted';
      if (signal?.aborted) return 'item_timeout';
      return 'unplayable';
    }
    const matched = groups.some(group => {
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
    if (matched) return 'playable';
    if (outerSignal?.aborted) return 'aborted';
    if (taskSignal?.aborted) return 'cancelled';
    if (Date.now() >= deadlineMs) return 'aborted';
    if (signal?.aborted) return 'item_timeout';
    return 'unplayable';
  } catch (error) {
    if (outerSignal?.aborted) return 'aborted';
    if (taskSignal?.aborted) return 'cancelled';
    if (Date.now() >= deadlineMs || error?.code === 'upstream_unavailable') {
      return 'aborted';
    }
    if (signal?.aborted) return 'item_timeout';
    return 'unplayable';
  } finally {
    cleanupTimeout();
    cleanupParent();
  }
}

async function filterPlayableWithBudget(candidates, neededCount, fetchText, outerSignal, deadlineMs) {
  if (neededCount <= 0 || !candidates.length) {
    return { items: [], partial: false, aborted: false };
  }
  const accepted = [];
  const activeTasks = new Set();
  let cursor = 0;
  let partial = false;
  let aborted = false;
  let stopNew = false;

  const getQuotaCutoff = () => {
    if (accepted.length < neededCount) return Infinity;
    accepted.sort((a, b) => a.index - b.index);
    return accepted[neededCount - 1].index;
  };

  const abortTasksAfterCutoff = cutoff => {
    for (const task of activeTasks) {
      if (task.index > cutoff) {
        task.cancelledByQuota = true;
        task.controller.abort();
      }
    }
  };

  const abortAllTasks = () => {
    for (const task of activeTasks) {
      task.controller.abort();
    }
  };

  const worker = async () => {
    while (!stopNew && cursor < candidates.length) {
      if (Date.now() >= deadlineMs || outerSignal?.aborted) {
        partial = true;
        aborted = true;
        stopNew = true;
        break;
      }
      const index = cursor++;
      if (index > getQuotaCutoff()) {
        stopNew = true;
        break;
      }
      const item = candidates[index];
      const task = { index, controller: new AbortController(), cancelledByQuota: false };
      activeTasks.add(task);
      let status;
      try {
        status = await isTitlePlayable(item, fetchText, outerSignal, task.controller.signal, deadlineMs);
      } finally {
        activeTasks.delete(task);
      }
      if (task.cancelledByQuota || status === 'cancelled') {
        break;
      }
      if (status === 'aborted') {
        partial = true;
        aborted = true;
        stopNew = true;
        abortAllTasks();
        break;
      }
      if (status === 'item_timeout') {
        partial = true;
        continue;
      }
      if (status === 'playable') {
        accepted.push({ index, item });
        const cutoff = getQuotaCutoff();
        if (cutoff < Infinity) {
          stopNew = true;
          abortTasksAfterCutoff(cutoff);
          break;
        }
      }
    }
  };

  const count = Math.min(PLAYABLE_CONCURRENCY, candidates.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  accepted.sort((a, b) => a.index - b.index);
  return { items: accepted.map(entry => entry.item), partial, aborted };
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
    const results = [];
    const seen = new Set();
    let rawStart = start;
    let total = 0;
    let exhausted = false;
    // 上游 recommend 偶尔混入 type: 'chart' 等非片目卡片，最多补抓 2 次确保凑齐 limit
    for (let attempt = 0; attempt < 3 && results.length < params.limit; attempt++) {
      const need = params.limit - results.length;
      const url = buildBrowseUrl(filterState, rawStart, need);
      const json = await fetchDoubanJson(url, fetchText, signal);
      const items = Array.isArray(json?.items) ? json.items : [];
      total = Number(json?.total) || total;
      if (!items.length) {
        exhausted = true;
        break;
      }
      for (const item of items) {
        if ((item?.type !== 'movie' && item?.type !== 'tv') || !item?.title || !item?.id) continue;
        const key = String(item.id);
        if (seen.has(key)) continue;
        seen.add(key);
        results.push(normalizeDoubanItem(item, { fallbackKind: params.kind }));
        if (results.length >= params.limit) break;
      }
      rawStart += items.length;
      if (total > 0 && rawStart >= total) {
        exhausted = true;
        break;
      }
    }
    return {
      kind: params.kind,
      page: params.page,
      has_more: results.length > 0 && !exhausted && rawStart < total,
      results
    };
  }

  const pageSize = DoubanFilter.PAGE_SIZE; // 24
  const offset = (params.page - 1) * params.limit;
  const targetCount = offset + params.limit + 1;
  const deadlineMs = Date.now() + PLAYABLE_DEADLINE_MS;
  const seenIds = new Set();
  let matched = [];
  let rawStart = 0;
  let exhausted = false;
  let partial = false;
  let aborted = false;

  // 豆瓣 sort=score 按最高分降序，max_rating=9.2 这类小数区间会被前 120+ 条 9.3–9.8 高分片挡住。
  // - 跨整数档（如 8.5..9.2）：并发抓取 [floor(min), floor(max)]（sort=S）与 [floor(max), ceil(max)]（sort=U），去重合并按评分降序；
  // - 同整数档小数区间（如 8.5..8.8）：避免退化为 score_range=8,8 死扫，
  //   非 playable 时固定扫描 4 页窗口（96 条，复用 10 分钟 doubanJsonCache 使翻页零额外请求）后再按评分降序切片，消除跨页漂移重复。
  const isFractionalMaxScore = (
    filterState.sort === 'score' &&
    maxRating !== null &&
    maxRating < 10 &&
    Math.floor(maxRating) < maxRating
  );
  const lowFloor = Math.max(0, Math.min(10, Math.floor(minRating ?? 0)));
  const highFloor = maxRating !== null ? Math.max(0, Math.min(10, Math.floor(maxRating))) : 10;
  const highCeil = maxRating !== null ? Math.min(10, Math.ceil(maxRating)) : 10;
  const splitHighScoreBand = isFractionalMaxScore && highFloor > lowFloor;
  const singleFractionalScoreBand = isFractionalMaxScore && highFloor <= lowFloor;
  const fixedFractionalWindow = singleFractionalScoreBand && !playable;
  const maxScanPages = fixedFractionalWindow ? SINGLE_FRACTIONAL_SCORE_WINDOW_PAGES : MAX_BROWSE_PAGES;
  const maxScanItems = splitHighScoreBand
    ? (MAX_BROWSE_PAGES + 2) * pageSize
    : maxScanPages * pageSize;

  if (offset >= maxScanItems) {
    return {
      kind: params.kind,
      page: params.page,
      has_more: false,
      ...(playable ? { partial: false } : {}),
      results: []
    };
  }

  if (splitHighScoreBand) {
    const lowerUrl = buildBrowseUrl(filterState, 0, pageSize, { scoreRangeOverride: `${lowFloor},${highFloor}`, sortOverride: 'score' });
    const upperUrl = buildBrowseUrl(filterState, 0, pageSize, { scoreRangeOverride: `${highFloor},${highCeil}`, sortOverride: 'hot' });
    const [lowerJson, upperJson] = await Promise.all([
      fetchDoubanJson(lowerUrl, fetchText, signal),
      fetchDoubanJson(upperUrl, fetchText, signal).catch(() => ({ items: [], total: 0 }))
    ]);
    const pool = [];
    for (const raw of [...(upperJson?.items || []), ...(lowerJson?.items || [])]) {
      if ((raw?.type !== 'movie' && raw?.type !== 'tv') || !raw?.title || !raw?.id) continue;
      const key = String(raw.id);
      if (seenIds.has(key)) continue;
      seenIds.add(key);
      const normalized = normalizeDoubanItem(raw, { fallbackKind: params.kind });
      if (matchesBrowseFilters(normalized, filterState)) {
        pool.push(normalized);
      }
    }
    pool.sort((a, b) => (b.rating || 0) - (a.rating || 0) || (b.rating_count || 0) - (a.rating_count || 0));
    if (playable && pool.length) {
      const checked = await filterPlayableWithBudget(pool, targetCount, fetchText, signal, deadlineMs);
      matched = checked.items;
      if (checked.partial) partial = true;
      if (checked.aborted) aborted = true;
    } else {
      matched = pool;
    }
    const lowerItems = Array.isArray(lowerJson?.items) ? lowerJson.items : [];
    const lowerTotal = Number(lowerJson?.total) || 0;
    rawStart = lowerItems.length;
    if (lowerItems.length === 0 || (lowerTotal > 0 && rawStart >= lowerTotal)) {
      exhausted = true;
    }
    if (matched.length >= targetCount || aborted || exhausted) {
      return {
        kind: params.kind,
        page: params.page,
        has_more: matched.length > offset + params.limit || (partial && offset + params.limit < maxScanItems),
        ...(playable ? { partial } : {}),
        results: matched.slice(offset, offset + params.limit)
      };
    }
  }

  for (let i = 0; i < maxScanPages; i++) {
    if (signal?.aborted) break;
    if (playable && Date.now() >= deadlineMs) {
      partial = true;
      break;
    }
    const scanOverride = splitHighScoreBand
      ? { scoreRangeOverride: `${lowFloor},${highFloor}`, sortOverride: 'score' }
      : (singleFractionalScoreBand
          ? { scoreRangeOverride: `${highFloor},${highCeil}`, sortOverride: 'hot' }
          : undefined);
    const url = buildBrowseUrl(filterState, rawStart, pageSize, scanOverride);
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

    if (singleFractionalScoreBand && playable && batch.length > 1) {
      batch.sort((a, b) => (b.rating || 0) - (a.rating || 0) || (b.rating_count || 0) - (a.rating_count || 0));
    }

    if (playable && batch.length) {
      const remainingNeed = targetCount - matched.length;
      const checked = await filterPlayableWithBudget(batch, remainingNeed, fetchText, signal, deadlineMs);
      matched.push(...checked.items);
      if (checked.partial) partial = true;
      if (checked.aborted) aborted = true;
    } else {
      matched.push(...batch);
    }

    rawStart += rawItems.length;
    if (rawItems.length === 0 || (total > 0 && rawStart >= total)) {
      exhausted = true;
      break;
    }
    if (aborted || (!fixedFractionalWindow && matched.length >= targetCount)) {
      break;
    }
  }

  // 仅固定扫描窗口（非 playable）做全窗口重排；playable=1 按批内降序追加，避免翻页扩窗重排导致跨页重复
  if (fixedFractionalWindow && matched.length > 1) {
    matched.sort((a, b) => (b.rating || 0) - (a.rating || 0) || (b.rating_count || 0) - (a.rating_count || 0));
  }

  const pageSlice = matched.slice(offset, offset + params.limit);
  const hasMore = matched.length > offset + params.limit || (partial && offset + params.limit < maxScanItems);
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

export async function resolveDoubanSubjectByTitleYear(
  title,
  year,
  kind,
  fetchText,
  signal,
  { failOpen = false, returnAmbiguous = false } = {}
) {
  const cleanTitle = cleanText(title);
  const wanted = catalog.normalizeTitle(cleanTitle);
  if (!wanted) return null;

  const url = `${DOUBAN_BASE}/search/movie?${new URLSearchParams({ q: cleanTitle, start: '0', count: '10' })}`;
  let data;
  try {
    data = await fetchDoubanJson(url, fetchText, signal, { timeout: 4000 });
  } catch (error) {
    if (failOpen || error?.status === 404) return null;
    throw error;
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
    const kindTarget = target?.type ? target : { ...target, type };
    matches.push({
      douban_id: id,
      title: candTitle,
      year: parsed.year,
      type,
      kind: inferDoubanKind(kindTarget, parsed.genres),
      yearDiff: wantedYear && candYear ? Math.abs(candYear - wantedYear) : 0,
      posterUrl
    });
  }

  if (!matches.length) return null;
  let pool = matches;
  if (wantedYear) {
    const exact = matches.filter(item => item.yearDiff === 0);
    pool = exact.length ? exact : matches;
  }
  if (pool.length === 1) {
    const { yearDiff: _diff, ...chosen } = pool[0];
    return chosen;
  }
  if (returnAmbiguous) {
    return {
      ambiguous: true,
      candidates: pool.slice(0, 6).map(({ yearDiff: _diff, ...cand }) => cand)
    };
  }
  return null;
}

export function listCharts() {
  return {
    charts: CHARTS.map(chart => ({
      name: chart.name,
      title: chart.title,
      kind: chart.kind,
      description: chart.description,
      path: buildQueryPath('/charts', { name: chart.name })
    }))
  };
}

export async function getChart({ name, limit = 10, page = 1, family = '0' }, { fetchText, signal } = {}) {
  const chart = CHARTS.find(entry => entry.name === name);
  if (!chart) return null;
  const applyFamily = family === '1';

  if (!applyFamily) {
    const start = (page - 1) * limit;
    const url = `${DOUBAN_BASE}/subject_collection/${encodeURIComponent(chart.collection)}/items?${new URLSearchParams({
      start: String(start),
      count: String(limit)
    })}`;
    const json = await fetchDoubanJson(url, fetchText, signal);
    const items = Array.isArray(json?.subject_collection_items) ? json.subject_collection_items : [];
    const total = Number(json?.total) || items.length;
    const results = items
      .filter(item => item?.title && item?.id)
      .map(item => normalizeDoubanItem(item, { fallbackKind: chart.kind }));
    return {
      name: chart.name,
      title: chart.title,
      kind: chart.kind,
      page,
      total,
      has_more: items.length > 0 && start + items.length < total,
      results
    };
  }

  const pageSize = 24;
  const maxScanItems = MAX_CHART_PAGES * pageSize;
  const offset = (page - 1) * limit;
  if (offset >= maxScanItems) {
    return {
      name: chart.name,
      title: chart.title,
      kind: chart.kind,
      page,
      total: 0,
      has_more: false,
      results: []
    };
  }
  const targetCount = offset + limit + 1;
  const seen = new Set();
  const matched = [];
  let rawStart = 0;
  let total = 0;

  for (let i = 0; i < MAX_CHART_PAGES; i++) {
    const url = `${DOUBAN_BASE}/subject_collection/${encodeURIComponent(chart.collection)}/items?${new URLSearchParams({
      start: String(rawStart),
      count: String(pageSize)
    })}`;
    const json = await fetchDoubanJson(url, fetchText, signal);
    const items = Array.isArray(json?.subject_collection_items) ? json.subject_collection_items : [];
    total = Number(json?.total) || total;
    if (!items.length) break;
    for (const item of items) {
      if (!item?.title || !item?.id) continue;
      const key = String(item.id);
      if (seen.has(key)) continue;
      seen.add(key);
      const normalized = normalizeDoubanItem(item, { fallbackKind: chart.kind });
      if (isFamilySafe(normalized)) matched.push(normalized);
    }
    rawStart += items.length;
    if (matched.length >= targetCount || (total > 0 && rawStart >= total)) break;
  }

  return {
    name: chart.name,
    title: chart.title,
    kind: chart.kind,
    page,
    total,
    has_more: matched.length > offset + limit,
    results: matched.slice(offset, offset + limit)
  };
}

export async function getSimilar({ douban_id: rawDoubanId, title, year, kind, limit = 10, family = '0' }, { fetchText, signal } = {}) {
  let doubanId = rawDoubanId || null;
  let sourceMeta = null;

  if (!doubanId) {
    const resolved = await resolveDoubanSubjectByTitleYear(title, year, kind, fetchText, signal, {
      returnAmbiguous: true
    });
    if (!resolved) return { notFound: true };
    if (resolved.ambiguous) {
      return {
        ambiguous: true,
        candidates: resolved.candidates.map(cand => ({
          douban_id: cand.douban_id,
          title: cand.title,
          year: cand.year,
          kind: cand.kind || inferDoubanKind({ type: cand.type }),
          poster_path: cand.posterUrl ? `/api/v1/poster?douban_id=${encodeURIComponent(cand.douban_id)}` : null,
          similar_path: buildQueryPath('/similar', {
            douban_id: cand.douban_id,
            family: family === '1' ? '1' : null,
            limit: limit === 10 ? null : limit
          })
        }))
      };
    }
    doubanId = resolved.douban_id;
    sourceMeta = {
      douban_id: resolved.douban_id,
      title: resolved.title,
      year: resolved.year,
      kind: resolved.kind || inferDoubanKind({ type: resolved.type }),
      poster_path: resolved.posterUrl ? `/api/v1/poster?douban_id=${encodeURIComponent(resolved.douban_id)}` : null
    };
  }

  const recUrl = `${DOUBAN_BASE}/movie/${encodeURIComponent(doubanId)}/recommendations`;
  let recData;
  let detailData = null;
  try {
    [recData, detailData] = await Promise.all([
      fetchDoubanJson(recUrl, fetchText, signal, { ttlMs: DETAIL_JSON_TTL_MS }),
      sourceMeta
        ? Promise.resolve(null)
        : fetchDoubanSubjectDetail(doubanId, fetchText, signal).catch(error => (
            error?.status === 404 ? { __notFound: true } : null
          ))
    ]);
  } catch (error) {
    if (error?.status === 404) return { notFound: true };
    throw error;
  }
  if (detailData?.__notFound) {
    return { notFound: true };
  }

  if (!sourceMeta) {
    if (detailData?.id) {
      const normalizedSource = normalizeDoubanItem(detailData);
      sourceMeta = {
        douban_id: normalizedSource.douban_id,
        title: normalizedSource.title,
        year: normalizedSource.year,
        kind: normalizedSource.kind,
        poster_path: normalizedSource.poster_path
      };
    } else {
      sourceMeta = {
        douban_id: doubanId,
        title: null,
        year: null,
        kind: null,
        poster_path: `/api/v1/poster?douban_id=${encodeURIComponent(doubanId)}`
      };
    }
  }

  const list = Array.isArray(recData) ? recData : (Array.isArray(recData?.items) ? recData.items : []);
  const applyFamily = family === '1';
  const normalized = list
    .filter(item => item?.title && item?.id)
    .map(item => normalizeDoubanItem(item))
    .filter(item => !applyFamily || isFamilySafe(item));

  return {
    source: sourceMeta,
    total: normalized.length,
    results: normalized.slice(0, limit)
  };
}

export async function getSubjectInfo({ douban_id: rawDoubanId, title, year, kind }, { fetchText, signal } = {}) {
  let doubanId = rawDoubanId || null;
  if (!doubanId) {
    const resolved = await resolveDoubanSubjectByTitleYear(title, year, kind, fetchText, signal, {
      returnAmbiguous: true
    });
    if (!resolved) return { notFound: true };
    if (resolved.ambiguous) {
      return {
        ambiguous: true,
        candidates: resolved.candidates.map(cand => ({
          douban_id: cand.douban_id,
          title: cand.title,
          year: cand.year,
          kind: cand.kind || inferDoubanKind({ type: cand.type }),
          poster_path: cand.posterUrl ? `/api/v1/poster?douban_id=${encodeURIComponent(cand.douban_id)}` : null,
          info_path: buildQueryPath('/info', { douban_id: cand.douban_id })
        }))
      };
    }
    doubanId = resolved.douban_id;
  }

  let data;
  try {
    data = await fetchDoubanSubjectDetail(doubanId, fetchText, signal);
  } catch (error) {
    if (error?.status === 404) return { notFound: true };
    throw error;
  }
  if (!data?.id) return { notFound: true };
  const base = normalizeDoubanItem(data);
  const fullSummary = cleanText(data.intro || data.description);
  const aka = Array.isArray(data.aka) ? [...new Set(data.aka.map(cleanText).filter(Boolean))] : [];
  const regions = Array.isArray(data.countries) ? extractNameList(data.countries) : (base.region ? [base.region] : []);
  const durations = Array.isArray(data.durations) ? [...new Set(data.durations.map(cleanText).filter(Boolean))] : [];
  const epCount = Number(data.episodes_count);
  const detailActors = extractNameList(data.actors);
  const actors = (detailActors.length ? detailActors : base.actors).slice(0, 12);

  return {
    douban_id: base.douban_id,
    title: base.title,
    aka,
    year: base.year,
    kind: base.kind,
    region: base.region,
    regions,
    genres: base.genres,
    directors: base.directors,
    actors,
    durations,
    episode_count: Number.isFinite(epCount) && epCount > 0 ? Math.round(epCount) : null,
    rating: base.rating,
    rating_count: base.rating_count,
    intro: base.intro,
    summary: fullSummary ? (fullSummary.length > 600 ? `${fullSummary.slice(0, 600)}…` : fullSummary) : null,
    poster_path: base.poster_path,
    play_path: base.play_path,
    similar_path: base.douban_id ? buildQueryPath('/similar', { douban_id: base.douban_id }) : null
  };
}

export function getFilters({ kind = null } = {}) {
  const years = DoubanFilter.yearOptions();
  const list = kind ? [kind] : [...BROWSE_KINDS];
  return {
    kinds: list.map(entryKind => ({
      kind: entryKind,
      genres: [...getAllowedGenresForKind(entryKind)],
      regions: [...getAllowedRegionsForKind(entryKind)],
      years: [...years]
    })),
    sorts: [
      { value: 'mixed', label: '综合排序' },
      { value: 'hot', label: '近期热度' },
      { value: 'new', label: '最新上映' },
      { value: 'score', label: '高分优先' }
    ],
    family_excluded_genres: [...FAMILY_EXCLUDED_GENRES],
    charts: listCharts().charts
  };
}

function normalizePersonKey(name) {
  return String(name || '').normalize('NFKC').toLowerCase().replace(/[\s·•.]+/g, '');
}

async function fetchSubjectSuggestFailOpen(name, fetchText, outerSignal) {
  const url = `https://movie.douban.com/j/subject_suggest?${new URLSearchParams({ q: name })}`;
  const { signal, cleanup } = combineSignal(SUGGEST_TIMEOUT_MS, outerSignal);
  try {
    const parsed = await fetchDoubanJson(url, fetchText, signal, { timeout: SUGGEST_TIMEOUT_MS });
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  } finally {
    cleanup();
  }
}

function pickDiverseSubjects(items, name, maxCount = 5) {
  const validTargets = [];
  const directMatched = [];
  const wantedKey = normalizePersonKey(name);
  for (const entry of items) {
    const target = entry?.target || entry;
    const type = target?.type || entry?.target_type;
    if ((type !== 'movie' && type !== 'tv') || !isValidDoubanId(target?.id)) continue;
    validTargets.push(target);
    const subtitle = String(target?.card_subtitle || '');
    if (subtitle.includes(name) || (wantedKey && normalizePersonKey(subtitle).includes(wantedKey))) {
      directMatched.push(target);
    }
  }
  // 豆瓣 card_subtitle 以中文译名为主；外文影人（如 Christopher Nolan）在 subject_suggest 失败时
  // 若直接命中为空，放宽至前序候选条目送入 /credits 匹配 latin_name
  const matched = directMatched.length > 0
    ? directMatched
    : (!/[\u4e00-\u9fff]/.test(String(name || '')) ? validTargets : []);
  const picked = [];
  const seenSignatures = new Set();
  for (const subject of matched) {
    if (picked.length >= maxCount) break;
    const parsed = parseCardSubtitle(subject.card_subtitle, subject);
    const sig = `${parsed.directors[0] || ''}|${parsed.actors[0] || ''}|${parsed.genres[0] || ''}`;
    if (seenSignatures.has(sig)) continue;
    seenSignatures.add(sig);
    picked.push(subject);
  }
  for (const subject of matched) {
    if (picked.length >= maxCount) break;
    if (!picked.some(item => String(item.id) === String(subject.id))) {
      picked.push(subject);
    }
  }
  return picked;
}

function candidateMatchesRole(candidate, role) {
  if (!role) return true;
  const roles = Array.isArray(candidate?.roles) ? candidate.roles : [];
  if (!roles.length) return true;
  if (role === '导演') return roles.some(r => r.includes('导演') && !r.includes('副导演'));
  if (role === '演员') return roles.some(r => /演员|配音/.test(r));
  return true;
}

function workMatchesRole(roles, role) {
  if (!role) return true;
  const list = Array.isArray(roles) ? roles : [];
  if (role === '导演') return list.some(r => r.includes('导演') && !r.includes('副导演'));
  if (role === '演员') return list.some(r => /演员|配音/.test(r));
  return true;
}

async function discoverPeopleByName(name, role, fetchText, signal) {
  const searchUrl = `${DOUBAN_BASE}/search/movie?${new URLSearchParams({ q: name, start: '0', count: '15' })}`;
  const [searchJson, suggestItems] = await Promise.all([
    fetchDoubanJson(searchUrl, fetchText, signal),
    fetchSubjectSuggestFailOpen(name, fetchText, signal)
  ]);

  const subjects = pickDiverseSubjects(Array.isArray(searchJson?.items) ? searchJson.items : [], name, 5);
  const creditsResults = await Promise.all(
    subjects.map(subject =>
      fetchDoubanJson(`${DOUBAN_BASE}/movie/${encodeURIComponent(subject.id)}/credits`, fetchText, signal, {
        ttlMs: DETAIL_JSON_TTL_MS
      })
        .then(data => ({ subject, items: Array.isArray(data?.items) ? data.items : [] }))
        .catch(() => ({ subject, items: [] }))
    )
  );

  const wantedKey = normalizePersonKey(name);
  const map = new Map();
  const upsert = ({ id, personName, latinName = '', roles = [], knownTitle = '' }) => {
    const cleanId = String(id || '').trim();
    if (!isValidDoubanId(cleanId)) return;
    const cleanName = cleanText(personName);
    if (!cleanName) return;
    const nameKey = normalizePersonKey(cleanName);
    const latinKey = normalizePersonKey(latinName);
    const exact = nameKey === wantedKey || (latinKey && latinKey === wantedKey);
    const partial = nameKey.includes(wantedKey) || (latinKey && latinKey.includes(wantedKey));
    if (!exact && !partial) return;

    let entry = map.get(cleanId);
    if (!entry) {
      entry = { id: cleanId, name: cleanName, exact: false, roles: new Set(), known_for: [] };
      map.set(cleanId, entry);
    }
    rememberDoubanPersonName(cleanId, cleanName);
    if (exact) entry.exact = true;
    for (const r of roles) {
      const value = cleanText(r);
      if (value) entry.roles.add(value);
    }
    const workTitle = cleanText(knownTitle);
    if (workTitle && !entry.known_for.includes(workTitle) && entry.known_for.length < 4) {
      entry.known_for.push(workTitle);
    }
  };

  for (const { subject, items } of creditsResults) {
    for (const person of items) {
      upsert({
        id: person?.id,
        personName: person?.name,
        latinName: person?.latin_name || '',
        roles: Array.isArray(person?.roles) ? person.roles : [],
        knownTitle: subject?.title || ''
      });
    }
  }

  for (const item of suggestItems) {
    if (item?.type !== 'celebrity') continue;
    upsert({
      id: item?.id,
      personName: item?.title,
      latinName: item?.sub_title || ''
    });
  }

  let candidates = [...map.values()].map(entry => ({
    id: entry.id,
    name: entry.name,
    exact: entry.exact,
    roles: [...entry.roles],
    known_for: entry.known_for
  }));

  const exactCandidates = candidates.filter(entry => entry.exact);
  if (exactCandidates.length > 0) {
    candidates = exactCandidates;
  }
  if (role && candidates.length > 1) {
    const byRole = candidates.filter(entry => candidateMatchesRole(entry, role));
    if (byRole.length > 0) {
      candidates = byRole;
    }
  }
  return candidates;
}

function matchesPeopleKind(item, targetKind) {
  if (!targetKind) return true;
  if (item.kind === targetKind) return true;
  // 仅在 /people 按动漫筛选时放宽匹配含「动画」类型的动画电影（不改动全局 inferDoubanKind）
  if (targetKind === '动漫' && Array.isArray(item.genres) && item.genres.includes('动画')) return true;
  return false;
}

async function fetchCelebrityNameFailOpen(personId, fetchText, signal) {
  const url = `${DOUBAN_BASE}/celebrity/${encodeURIComponent(personId)}`;
  try {
    const json = await fetchDoubanJson(url, fetchText, signal, { timeout: 1500, ttlMs: DETAIL_JSON_TTL_MS });
    const name = cleanText(json?.name || json?.title);
    if (name) rememberDoubanPersonName(personId, name);
    return name || null;
  } catch {
    return null;
  }
}

export async function getPeopleWorks(params, { fetchText, signal } = {}) {
  const { name, id: rawId, role, kind, sort = 'mixed', min_rating: minRating = null, family = '0', limit = 10, page = 1 } = params;
  let personId = rawId || null;
  let personMeta = null;

  if (!personId) {
    const candidates = await discoverPeopleByName(name, role, fetchText, signal);
    if (!candidates.length) {
      return { notFound: true };
    }
    if (candidates.length > 1) {
      return {
        ambiguous: true,
        candidates: candidates.map(cand => ({
          id: cand.id,
          name: cand.name,
          roles: cand.roles,
          known_for: cand.known_for,
          people_path: buildQueryPath('/people', {
            id: cand.id,
            role,
            kind,
            sort: sort === 'mixed' ? null : sort,
            min_rating: minRating,
            family: family === '1' ? '1' : null,
            limit
          })
        }))
      };
    }
    personId = candidates[0].id;
    personMeta = { id: candidates[0].id, name: candidates[0].name, roles: candidates[0].roles };
  } else {
    personMeta = { id: personId, name: name || getCachedDoubanPersonName(personId) || null, roles: [] };
  }

  // 按 id 直查且缓存无影人名时，与 /works 并发发起轻量 celebrity 查询补回 person.name，绝不阻塞主请求
  const celebController = !personMeta.name ? new AbortController() : null;
  const celebCombined = celebController ? combineSignal(signal, celebController.signal) : null;
  const celebNamePromise = celebCombined
    ? fetchCelebrityNameFailOpen(personId, fetchText, celebCombined.signal)
    : null;

  const doubanSort = sort === 'new' ? 'time' : 'vote';
  const offset = (page - 1) * limit;
  const applyFamily = family === '1';
  const allRoles = new Set(personMeta.roles);
  const filtered = [];
  const seenWorkIds = new Set();

  try {
    // 固定扫描最多前 100 部作品（两页 50 条）且仅归一化一次，避免 sort=mixed 跨页扩窗重排漂移
    for (const start of [0, 50]) {
      const url = `${DOUBAN_BASE}/celebrity/${encodeURIComponent(personId)}/works?${new URLSearchParams({
        start: String(start),
        count: '50',
        sort: doubanSort
      })}`;
      let json;
      try {
        json = await fetchDoubanJson(url, fetchText, signal, { ttlMs: DETAIL_JSON_TTL_MS });
      } catch (error) {
        if (error?.status === 404) {
          if (start === 0) return { notFound: true };
          break;
        }
        throw error;
      }
      if (!personMeta.name) {
        const inlineName = cleanText(json?.celebrity?.name || json?.person?.name || json?.name);
        if (inlineName) {
          personMeta.name = inlineName;
          rememberDoubanPersonName(personId, inlineName);
          celebController?.abort();
        }
      }
      const works = Array.isArray(json?.works) ? json.works : [];
      const total = Number(json?.total) || works.length;
      for (const entry of works) {
        const subject = entry?.work || entry?.subject;
        if (!subject?.id || !subject?.title) continue;
        const wid = String(subject.id);
        if (seenWorkIds.has(wid)) continue;
        seenWorkIds.add(wid);
        const roles = Array.isArray(entry?.roles) ? entry.roles.map(cleanText).filter(Boolean) : [];
        for (const r of roles) allRoles.add(r);
        if (!workMatchesRole(roles, role)) continue;
        const item = normalizeDoubanItem(subject);
        if (!matchesPeopleKind(item, kind)) continue;
        if (minRating !== null && (item.rating === null || item.rating < minRating)) continue;
        if (applyFamily && !isFamilySafe(item)) continue;
        filtered.push({ ...item, person_roles: roles });
      }
      if (start === 0 && (total <= 50 || works.length < 50)) break;
    }

    if (!personMeta.name && celebNamePromise) {
      let graceTimer = null;
      try {
        const resolvedName = await Promise.race([
          celebNamePromise,
          new Promise(resolve => {
            graceTimer = setTimeout(() => resolve(null), 250);
          })
        ]);
        if (resolvedName) personMeta.name = resolvedName;
      } finally {
        clearTimeout(graceTimer);
      }
    }
  } finally {
    celebController?.abort();
    celebCombined?.cleanup();
  }

  const sortScore = item => (item.rating || 0) * Math.log10((item.rating_count || 10) + 10);
  filtered.sort((a, b) => {
    if (sort === 'score') return (b.rating || 0) - (a.rating || 0) || (b.rating_count || 0) - (a.rating_count || 0);
    if (sort === 'new') return (Number(b.year) || 0) - (Number(a.year) || 0) || (b.rating || 0) - (a.rating || 0);
    if (sort === 'hot') return (b.rating_count || 0) - (a.rating_count || 0) || (b.rating || 0) - (a.rating || 0);
    return sortScore(b) - sortScore(a);
  });

  return {
    person: {
      id: personMeta.id,
      name: personMeta.name,
      roles: [...allRoles].slice(0, 10)
    },
    page,
    total: filtered.length,
    has_more: filtered.length > offset + limit,
    results: filtered.slice(offset, offset + limit)
  };
}
