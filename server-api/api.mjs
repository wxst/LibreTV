// 点播 API（/api/v1）：只读、只接受 GET、key 只认请求头。Cloudflare 与 Node 共用这一份，
// 由各平台传入 fetchText(url, { timeout, accept, referer, signal }) => { body, url }。
import { DoubanFilter, SearchFilter, SITES } from './shared.mjs';
import * as catalog from './catalog.mjs';
import {
  BROWSE_KINDS,
  BROWSE_SORTS,
  CHART_NAMES,
  browseDouban,
  getAllowedGenresForKind,
  getAllowedRegionsForKind,
  getChart,
  getFilters,
  getPeopleWorks,
  getSimilar,
  getSubjectInfo,
  isValidDoubanId,
  listCharts,
  splitCommaList,
  validApiYear
} from './douban.mjs';
import { loadPoster } from './poster.mjs';
import { M3U8_CONTENT_TYPE } from './hls-rewrite.mjs';
import { buildQueryPath, combineSignal } from './http-utils.mjs';
import { MIN_API_KEY_LENGTH, isStealthApiHidden } from './runtime-policy.mjs';
import { PLAYLIST_TOTAL_TIMEOUT_MS, loadPlaylist } from './stream.mjs';
import { guide, openapi } from './docs.mjs';

const MAX_EXCLUDE_LENGTH = 400;
const FIRST_PLAYABLE_BUDGET_MS = 6000;
const isHlsUrl = url => /\.m3u8(\?|$)/i.test(String(url || ''));
const KINDS = ['电影', '剧集', '动漫', '综艺', '纪录片', '短剧'];
const SUBJECT_HINT_KINDS = [...BROWSE_KINDS, '剧集'];
const SORTS = BROWSE_SORTS;
// 出现在网址里的这些参数一律当作「把 key 写进了网址」
const KEY_PARAMS = /^(?:x[-_]?)?(?:api[-_]?key|key|token|access[-_]?token|auth|authorization|secret|password|bearer)$/i;

class ApiError extends Error {
  constructor(status, code, message, hint, extra) {
    super(message);
    Object.assign(this, { status, code, hint, extra });
  }
}

const id = { description: '片目编号，来自 search 或 play 的返回值，形如 ffzy:12345，不要自己编' };
const maxHeight = { type: 'integer', min: 144, max: 4320, description: '画面高度上限，如 720。只在片源提供多档清晰度时有效' };
const kind = { enum: KINDS, description: '类别' };
const year = { type: 'integer', min: 1900, max: 2100, description: '年份' };

export const ROUTES = {
  '/': {
    id: 'index', summary: '接口清单', params: {}, run: () => ({
      name: 'LibreTV 点播 API', version: 'v1', readonly: true, guide: '/api/v1/guide', openapi: '/api/v1/openapi.json',
      endpoints: Object.entries(ROUTES).filter(([path]) => path !== '/').map(([path, route]) => ({ path: `/api/v1${path}`, summary: route.summary }))
    })
  },
  '/guide': { id: 'guide', summary: '给 agent 看的使用说明（Markdown）', params: {}, run: () => markdown(guide()) },
  '/openapi.json': { id: 'openapi', summary: 'OpenAPI 3.1 描述，可直接生成工具', params: {}, run: () => openapi(ROUTES) },
  '/search': {
    id: 'searchVideos',
    summary: '按片名搜索。用户只说了片名的一部分，或想知道有哪些版本时使用；想直接播放请用 play',
    params: {
      q: { required: true, maxLength: 60, description: '片名或片名的一部分。不支持演员、导演、剧情描述' },
      kind, year,
      limit: { type: 'integer', min: 1, max: 30, default: 10, description: '最多返回几部' }
    },
    run: search
  },
  '/detail': {
    id: 'getVideoDetail', summary: '一部片的简介、演员、评分和分集列表',
    params: { id: { ...id, required: true } }, run: detail
  },
  '/play': {
    id: 'getPlayback',
    summary: '取得可播放的地址。给片名就行，会自动挑一条能用的线路；同名片有多部时返回 409 和候选列表',
    params: {
      title: { maxLength: 60, description: '完整片名，续作要带上季数，如「庆余年第二季」。与 id 二选一' },
      id: { ...id, description: `${id.description}。与 title 二选一` },
      year, kind,
      episode: { maxLength: 40, description: '第几集：数字、分集名（如「第5期上」），或 latest 表示最新一集。不填为第一集' },
      index: { type: 'integer', min: 1, max: 10000, description: '分集在该片目列表里的序号，配合 id 使用，来自返回的 next / previous；与 episode 二选一' },
      fallback_title: { maxLength: 60, description: '配合 id 使用：仅当原片目失效或源站不可达时，按该片名回退查找其他线路' },
      fallback_year: { type: 'integer', min: 1900, max: 2100, description: '配合 id 与 fallback_title 使用的回退年份' },
      fallback_kind: { enum: KINDS, description: '配合 id 与 fallback_title 使用的回退类别' },
      fallback_episode: { maxLength: 40, description: '配合 id 与 fallback_title 使用的回退分集名（如「第1期下」），用于冷缓存换线时精确对齐分集' },
      max_height: maxHeight,
      exclude: { maxLength: MAX_EXCLUDE_LENGTH, description: '不要用的线路（片目编号，逗号分隔，最多 400 字符，自动保留最近的编号）。换线路时直接请求返回的 switch_line_path 即可' }
    },
    run: play
  },
  '/playlist': {
    id: 'getPlaylist', summary: '去掉广告后的播放列表文件（m3u8 文本），地址由 play 返回的 playlist_path 给出',
    params: { id: { ...id, required: true }, index: { type: 'integer', min: 1, max: 10000, default: 1, description: '分集序号' }, max_height: maxHeight },
    run: playlist
  },
  '/poster': {
    id: 'getPoster',
    summary: '取得海报图片（由服务端代理取图并校验格式、大小和内网限制；仅接收片目 id 或 douban_id）',
    params: {
      id: { ...id, description: `${id.description}。与 douban_id 二选一` },
      douban_id: { maxLength: 12, description: '豆瓣条目数字编号（4 到 12 位），来自 browse / charts 等接口。与 id 二选一' },
      width: { type: 'integer', min: 160, max: 600, description: '期望宽度（像素，160 到 600）。豆瓣图会自动挑选接近尺寸' }
    },
    run: poster
  },
  '/browse': {
    id: 'browseVideos',
    summary: '热门与分类推荐（豆瓣数据）。支持评分区间、多类型、排除类型、家庭友好与仅返回有片源条目',
    params: {
      kind: { enum: [...BROWSE_KINDS], default: '电影', description: '类别' },
      genre: { maxLength: 60, description: '类型，支持逗号分隔多个（最多 5 个，需同时满足）。可用值见 /api/v1/filters' },
      exclude_genre: { maxLength: 60, description: '排除类型，逗号分隔（最多 10 个）' },
      region: { maxLength: 10, description: '地区。可用值见 /api/v1/filters' },
      year: { maxLength: 10, description: '最近 7 年内的年份，或 2020年代、2010年代、2000年代、90年代、80年代、70年代、60年代、更早' },
      min_rating: { type: 'number', min: 0, max: 10, description: '最低豆瓣评分（0 到 10，可带小数，如 8.5）' },
      max_rating: { type: 'number', min: 0, max: 10, description: '最高豆瓣评分（0 到 10，可带小数，如 9.5）' },
      family: { enum: ['0', '1'], default: '0', description: '设为 1 时过滤恐怖、惊悚、情色、犯罪、同性等及已知成人向动画/作品' },
      playable: { enum: ['0', '1'], default: '0', description: '设为 1 时仅返回当前资源站确实搜得到的条目；超时则返回已确认结果并标明 partial: true' },
      sort: { enum: Object.keys(SORTS), default: 'mixed', description: 'mixed 综合，hot 近期热度，new 最新上映，score 高分优先' },
      limit: { type: 'integer', min: 1, max: 24, default: 10, description: '每页几部' },
      page: { type: 'integer', min: 1, max: 20, default: 1, description: '第几页' }
    },
    run: browse
  },
  '/charts': {
    id: 'getCharts',
    summary: '豆瓣榜单（Top250、正在热映、实时热门电影、近期热门剧集、热门综艺、热门动画、热门纪录片等）；不传 name 时列出全部榜单',
    params: {
      name: { enum: [...CHART_NAMES], description: '榜单代号；省略时返回所有可用榜单列表' },
      family: { enum: ['0', '1'], default: '0', description: '设为 1 时过滤恐怖、惊悚、犯罪等及已知成人向作品' },
      limit: { type: 'integer', min: 1, max: 24, default: 10, description: '每页几部' },
      page: { type: 'integer', min: 1, max: 20, default: 1, description: '第几页' }
    },
    run: charts
  },
  '/similar': {
    id: 'getSimilar',
    summary: '和某部片类似的作品推荐（豆瓣数据）。传 douban_id，或 title（可带 year、kind）',
    params: {
      douban_id: { maxLength: 12, description: '豆瓣条目数字编号（4 到 12 位）。与 title 二选一' },
      title: { maxLength: 60, description: '片名，配合 year 更准。与 douban_id 二选一' },
      year,
      kind: { enum: SUBJECT_HINT_KINDS, description: '可选类别提示（兼容「剧集」等同于「电视剧」）' },
      family: { enum: ['0', '1'], default: '0', description: '设为 1 时过滤不适合家庭观看的内容' },
      limit: { type: 'integer', min: 1, max: 20, default: 10, description: '最多返回几部' }
    },
    run: similar
  },
  '/people': {
    id: 'findByPerson',
    summary: '按演员或导演查找作品（豆瓣数据）。同名影人会返回 409 candidates，不会乱猜',
    params: {
      name: { maxLength: 40, description: '演员或导演姓名。与 id 二选一' },
      id: { maxLength: 12, description: '豆瓣影人编号（来自 409 candidates 的 id 或 people_path）。与 name 二选一' },
      role: { enum: ['演员', '导演'], description: '按角色筛选' },
      kind: { enum: [...BROWSE_KINDS], description: '按类别筛选' },
      sort: { enum: Object.keys(SORTS), default: 'mixed', description: 'mixed 综合，hot 热度优先，new 年份最新，score 高分优先' },
      min_rating: { type: 'number', min: 0, max: 10, description: '最低豆瓣评分（0 到 10，可带小数）' },
      family: { enum: ['0', '1'], default: '0', description: '设为 1 时过滤不适合家庭观看的内容' },
      limit: { type: 'integer', min: 1, max: 24, default: 10, description: '每页几部' },
      page: { type: 'integer', min: 1, max: 10, default: 1, description: '第几页' }
    },
    run: people
  },
  '/info': {
    id: 'getSubjectInfo',
    summary: '片子资料（豆瓣简介、类型、导演、演员、片长、别名、评分与人数、海报），不依赖有没有片源',
    params: {
      douban_id: { maxLength: 12, description: '豆瓣条目数字编号（4 到 12 位）。与 title 二选一' },
      title: { maxLength: 60, description: '片名，配合 year 更准。与 douban_id 二选一' },
      year,
      kind: { enum: SUBJECT_HINT_KINDS, description: '可选类别提示（兼容「剧集」等同于「电视剧」）' }
    },
    run: info
  },
  '/filters': {
    id: 'getFilters',
    summary: '返回各类别当前可用的类型、地区、年代、排序、家庭过滤排除类型与榜单清单',
    params: {
      kind: { enum: [...BROWSE_KINDS], description: '可选，只看某一类别的筛选项' }
    },
    run: filters
  }
};

const markdown = body => new Response(body, { headers: { 'content-type': 'text/markdown; charset=utf-8' } });

function safeParamName(name, apiKey) {
  if (/^[a-z][a-z0-9_]{0,23}$/i.test(name) && !KEY_PARAMS.test(name) && !(apiKey && name.includes(apiKey))) {
    return name;
  }
  return '(已隐藏)';
}

function readParams(route, query, apiKey = '') {
  const values = {};
  for (const name of new Set(query.keys())) {
    if (!Object.hasOwn(route.params, name)) {
      throw new ApiError(400, 'unknown_parameter', `不支持参数 ${safeParamName(name, apiKey)}`, `可用参数：${Object.keys(route.params).join('、') || '无'}`);
    }
    if (query.getAll(name).length > 1) throw new ApiError(400, 'invalid_parameter', `参数 ${name} 只能出现一次`);
  }
  for (const [name, spec] of Object.entries(route.params)) {
    const raw = (query.get(name) ?? '').trim();
    const fail = message => { throw new ApiError(400, 'invalid_parameter', `参数 ${name} ${message}`, spec.description); };
    if (!raw) {
      if (spec.required) throw new ApiError(400, 'missing_parameter', `缺少参数 ${name}`, spec.description);
      values[name] = spec.default ?? null;
    } else if (spec.type === 'integer') {
      if (!/^\d{1,6}$/.test(raw) || Number(raw) < spec.min || Number(raw) > spec.max) fail(`应为 ${spec.min} 到 ${spec.max} 的整数`);
      values[name] = Number(raw);
    } else if (spec.type === 'number') {
      if (!/^\d+(?:\.\d{1,2})?$/.test(raw) || Number(raw) < spec.min || Number(raw) > spec.max) fail(`应为 ${spec.min} 到 ${spec.max} 的数字`);
      values[name] = Number(raw);
    } else {
      if (spec.enum && !spec.enum.includes(raw)) fail(`只能是：${spec.enum.join('、')}`);
      if (spec.maxLength && raw.length > spec.maxLength) fail(`最长 ${spec.maxLength} 个字`);
      values[name] = raw;
    }
  }
  if (values.id) {
    if (route.id === 'findByPerson') {
      if (!isValidDoubanId(values.id)) {
        throw new ApiError(400, 'invalid_parameter', '参数 id 应为 4 到 12 位豆瓣影人数字编号', route.params.id.description);
      }
    } else if (!catalog.parseId(values.id)) {
      throw new ApiError(400, 'invalid_id', '片目编号无效', id.description);
    }
  }
  if (values.douban_id && !isValidDoubanId(values.douban_id)) throw new ApiError(400, 'invalid_parameter', '参数 douban_id 应为 4 到 12 位数字');
  if (values.exclude) {
    const invalid = values.exclude.split(',').map(value => value.trim()).filter(Boolean).find(value => !catalog.parseId(value));
    if (invalid) throw new ApiError(400, 'invalid_parameter', '参数 exclude 包含无效片目编号', route.params.exclude.description);
  }
  return values;
}

const upstream = error => new ApiError(502, 'upstream_unavailable', '资源站暂时没有响应', '稍后重试一次；仍失败就告诉用户片源暂时不可用', { detail: String(error?.message || '').slice(0, 120) });

async function findGroups(title, params, fetchText, yearSlack = 0, signal, options = {}) {
  let groups;
  try {
    groups = await catalog.searchTitles(title, fetchText, signal, {
      kind: params.kind || null,
      year: params.year || null,
      yearSlack,
      excluded: options.excluded || null,
      hasCandidate: options.hasCandidate || null
    });
  } catch (error) {
    throw upstream(error);
  }
  const found = groups.map(group => ({ group, info: catalog.summarize(group) })).filter(({ info }) => !params.kind || info.kind === params.kind);
  if (!params.year) return found;
  const within = slack => found.filter(({ group }) => group.some(item => {
    const itemYear = Number(SearchFilter.yearOf(item));
    return itemYear && Math.abs(itemYear - params.year) <= slack;
  }));
  const same = within(0);
  return same.length || !yearSlack ? same : within(yearSlack);
}

const publicInfo = ({ source_ids, ...info }) => ({ ...info, lines: source_ids.length });

async function search(params, { fetchText, signal }) {
  const found = await findGroups(params.q, params, fetchText, 0, signal);
  return {
    query: params.q, total: found.length,
    results: found.slice(0, params.limit).map(({ info }) => publicInfo(info)),
    ...(found.length ? {} : { hint: '没有找到。换个说法、只用片名主体，或去掉年份和类别再试一次' })
  };
}

async function fetchItem(value, fetchText, signal) {
  let item;
  try { item = await catalog.getItem(value, fetchText, signal); } catch (error) { throw upstream(error); }
  if (!item) throw new ApiError(404, 'not_found', '没有这个片目', '片目编号可能已失效，请用片名重新搜索');
  return item;
}

async function detail(params, { fetchText, signal }) {
  return catalog.describeItem(await fetchItem(params.id, fetchText, signal));
}

async function resolveLinesByTitle({ title, year, kind, episode, allowSingleEpisodeFallback = false, excluded }, fetchText, signal) {
  const found = await findGroups(title, { year, kind }, fetchText, 1, signal, { excluded }); // 豆瓣和资源站登记的年份常差一年
  if (!found.length) throw new ApiError(404, 'not_found', `没有找到《${title}》`, '检查片名，或去掉年份和类别再试；也可以先用 search 搜片名的一部分');
  const name = catalog.normalizeTitle(title);
  // 依次看：片名完全相同；没说第几季就当第一季；别名相同
  const names = [
    item => catalog.normalizeTitle(item.vod_name) === name,
    item => catalog.normalizeTitle(item.vod_name) === `${name}第一季`,
    item => String(item.vod_sub || '').split(/[,，/]/).some(value => catalog.normalizeTitle(value) === name)
  ];
  const exact = names.map(same => found.filter(({ group }) => group.some(same))).find(list => list.length) || [];
  if (exact.length !== 1) {
    throw new ApiError(409, 'needs_choice', exact.length ? `有 ${exact.length} 部片都叫这个名字` : '没有完全同名的片，找到这些相近的',
      '把候选念给用户选，再用选中的 id 请求 play', { choices: (exact.length ? exact : found).slice(0, 6).map(({ info }) => publicInfo(info)) });
  }
  const candidates = exact[0].group.map(item => {
    const episodes = catalog.episodesOf(item);
    let at = catalog.findEpisode(episodes, episode);
    if (at < 0 && allowSingleEpisodeFallback && episodes.length === 1) {
      at = 0;
    }
    return { item, episodes, at };
  });
  // 「最新一集」先剔除 excluded 再计算最大集数基准，避免故障源多 1 集导致误返 404 no_more_lines
  if (episode === 'latest') {
    const playable = candidates.filter(line => line.at >= 0);
    const activePlayable = excluded?.size
      ? playable.filter(line => !excluded.has(catalog.idOf(line.item)))
      : playable;
    const pool = activePlayable.length ? activePlayable : playable;
    if (!pool.length) {
      const longest = [...candidates].sort((a, b) => b.episodes.length - a.episodes.length)[0];
      throw episodeMissing(longest.item, longest.episodes);
    }
    const maxLatestEpisodes = pool.reduce((max, line) => Math.max(max, line.episodes.length), 0);
    return pool.filter(line => line.episodes.length === maxLatestEpisodes);
  }
  const lines = candidates.filter(line => line.at >= 0);
  if (!lines.length) {
    const longest = [...candidates].sort((a, b) => b.episodes.length - a.episodes.length)[0];
    throw episodeMissing(longest.item, longest.episodes);
  }
  return lines;
}

const fitsHeight = (ready, maxHeight) => !maxHeight || !ready?.stream?.height || ready.stream.height <= maxHeight;

async function play(params, { fetchText, signal }) {
  if (Boolean(params.title) === Boolean(params.id)) throw new ApiError(400, 'invalid_parameter', 'title 和 id 要给且只能给一个');
  if (params.index && (params.episode || !params.id)) throw new ApiError(400, 'invalid_parameter', 'index 只能和 id 一起用，且不能再给 episode');
  if (!params.id && (params.fallback_title || params.fallback_year || params.fallback_kind || params.fallback_episode)) {
    throw new ApiError(400, 'invalid_parameter', 'fallback_* 参数只能和 id 一起用');
  }
  if (params.fallback_episode && !params.fallback_title) {
    throw new ApiError(400, 'invalid_parameter', 'fallback_episode 需要配合 id 和 fallback_title 一起用');
  }
  const excluded = new Set((params.exclude || '').split(',').map(value => value.trim()).filter(Boolean));

  const runFallbackByTitle = async () => {
    const fallbackEpisode = params.fallback_episode || params.episode || (params.index ? String(params.index) : null);
    const allowSingleEpisodeFallback = Boolean(
      params.fallback_episode &&
      !params.episode &&
      params.index === 1 &&
      catalog.episodeNumber(params.fallback_episode) === null
    );
    const fallbackLines = (await resolveLinesByTitle({
      title: params.fallback_title,
      year: params.fallback_year,
      kind: params.fallback_kind,
      episode: fallbackEpisode,
      allowSingleEpisodeFallback,
      excluded
    }, fetchText, signal)).filter(line => !excluded.has(catalog.idOf(line.item)));
    if (!fallbackLines.length) throw new ApiError(404, 'no_more_lines', '没有其他线路了', '去掉 exclude 可以从第一条线路重新开始');
    return playback(await firstPlayable(fallbackLines, params, fetchText, signal), params, excluded);
  };

  if (params.id) {
    let own;
    if (excluded.has(params.id) && params.fallback_title) {
      // switch_line_path 换线：优先命中本地缓存，未命中直接切入 fallback_title 换线，
      // 避免无状态/冷缓存实例先死等已排除慢源 SOURCE_TIMEOUT (6000ms)
      own = catalog.getCachedItem(params.id);
      if (!own) {
        return runFallbackByTitle();
      }
    } else {
      try {
        own = await fetchItem(params.id, fetchText, signal);
      } catch (error) {
        if (params.fallback_title && !signal?.aborted && (error?.status === 404 || error?.status === 502)) {
          return runFallbackByTitle();
        }
        throw error;
      }
    }

    const episodes = catalog.episodesOf(own);
    const at = params.index ? params.index - 1 : catalog.findEpisode(episodes, params.episode);
    if (!episodes[at]) throw episodeMissing(own, episodes);

    let ownTooHigh = null;
    let ownFailed = false;
    let probeBudgetMs = FIRST_PLAYABLE_BUDGET_MS;
    // 自己这条线路可用且满足 max_height 时直接返回，切下一集更快；
    // 显式 id 为直链视频文件（如 .mp4）且未被 exclude 时直接快路径返回，不再触发跨站 12s 搜索；
    // 超出 max_height 时记为备选并继续查其他线路，避免提前返回高码率版本；
    // 失败时不塞回 lines，避免对同一条失效 m3u8 二次抓取；并与备选线路探测共享单份总预算。
    if (!excluded.has(params.id)) {
      if (!isHlsUrl(episodes[at].url)) {
        return playback({ item: own, episodes, at, verified: false, stream: null }, params, excluded);
      }
      const ownProbeStartedAt = Date.now();
      const ready = await firstPlayable([{ item: own, episodes, at }], params, fetchText, signal, {
        budgetMs: probeBudgetMs
      });
      probeBudgetMs = Math.max(0, probeBudgetMs - Math.max(0, Date.now() - ownProbeStartedAt));
      if (ready?.verified) {
        if (fitsHeight(ready, params.max_height)) return playback(ready, params, excluded);
        ownTooHigh = ready;
      } else {
        ownFailed = true;
      }
      if (ownFailed && probeBudgetMs <= 0) {
        return playback({ item: own, episodes, at, verified: false, stream: null }, params, excluded);
      }
    }

    const extractAlternativeLines = candidateGroups => {
      const group = findMatchingGroup(candidateGroups, params.id, own);
      const wanted = episodes[at].name;
      const altLines = [];
      for (const item of group) {
        const candidateId = catalog.idOf(item);
        if (candidateId === params.id || excluded.has(candidateId)) continue;
        const list = catalog.episodesOf(item);
        const same = episodes.length === 1 && list.length === 1 ? 0 : catalog.findEpisode(list, wanted || String(at + 1));
        if (list[same]) altLines.push({ item, episodes: list, at: same });
      }
      return altLines;
    };

    const switchExcluded = new Set(excluded);
    switchExcluded.add(params.id);
    const switchOptions = {
      excluded: switchExcluded,
      hasCandidate: rawGroups => extractAlternativeLines(rawGroups.map(group => ({ group, info: catalog.summarize(group) }))).length > 0
    };

    const found = excluded.has(params.id)
      ? await findGroups(own.vod_name, {}, fetchText, 0, signal, switchOptions)
      : await findGroups(own.vod_name, {}, fetchText, 0, signal, switchOptions).catch(error => {
        if (signal?.aborted) throw error;
        return [];
      });
    const lines = extractAlternativeLines(found);

    if (lines.length) {
      const chosen = probeBudgetMs > 0
        ? await firstPlayable(lines, params, fetchText, signal, { budgetMs: probeBudgetMs })
        : { ...lines[0], verified: false, stream: null };
      if (chosen?.verified && fitsHeight(chosen, params.max_height)) {
        return playback(chosen, params, excluded);
      }
      if (ownTooHigh && (!chosen?.verified || (chosen.stream?.height || Infinity) >= (ownTooHigh.stream?.height || Infinity))) {
        return playback(ownTooHigh, params, excluded);
      }
      if (chosen?.verified) {
        return playback(chosen, params, excluded);
      }
      if (ownFailed) {
        return playback({ item: own, episodes, at, verified: false, stream: null }, params, excluded);
      }
      return playback(chosen, params, excluded);
    }

    if (ownTooHigh) return playback(ownTooHigh, params, excluded);
    if (ownFailed) return playback({ item: own, episodes, at, verified: false, stream: null }, params, excluded);
    throw new ApiError(404, 'no_more_lines', '没有其他线路了', '去掉 exclude 可以从第一条线路重新开始');
  }

  const lines = (await resolveLinesByTitle({
    title: params.title,
    year: params.year,
    kind: params.kind,
    episode: params.episode,
    excluded
  }, fetchText, signal)).filter(line => !excluded.has(catalog.idOf(line.item)));
  if (!lines.length) throw new ApiError(404, 'no_more_lines', '没有其他线路了', '去掉 exclude 可以从第一条线路重新开始');
  return playback(await firstPlayable(lines, params, fetchText, signal), params, excluded);
}

function findMatchingGroup(found, itemId, own) {
  const exactId = found.find(entry => entry.group.some(item => catalog.idOf(item) === itemId));
  if (exactId) return exactId.group;
  // 原线路未出现在搜索结果时，退回按片名 + 类别（「其他」视作通配）+ 年份（±1）匹配唯一候选组
  const ownInfo = catalog.summarize([own]);
  const ownName = catalog.normalizeTitle(own.vod_name);
  const ownYear = Number(ownInfo.year) || 0;
  const sameName = found.filter(({ group }) => group.some(item => catalog.normalizeTitle(item.vod_name) === ownName));
  const pool = ownInfo.kind && ownInfo.kind !== '其他'
    ? sameName.filter(({ info }) => !info.kind || info.kind === '其他' || info.kind === ownInfo.kind)
    : sameName;
  let matched = pool;
  if (ownYear && pool.length) {
    const exactYear = pool.filter(({ group }) => group.some(item => Number(SearchFilter.yearOf(item)) === ownYear));
    const nearYear = pool.filter(({ group }) => group.some(item => {
      const y = Number(SearchFilter.yearOf(item));
      return !y || Math.abs(y - ownYear) <= 1;
    }));
    matched = exactYear.length ? exactYear : nearYear;
  }
  return matched.length === 1 ? matched[0].group : [];
}

function episodeMissing(item, episodes) {
  return new ApiError(404, 'episode_not_found', `《${item.vod_name}》没有这一集`, '告诉用户目前有哪些集，或用 episode=latest 播放最新一集',
    { id: catalog.idOf(item), episode_count: episodes.length, latest: episodes.at(-1)?.name || null });
}

function isTimeoutFailure(error, budgetSignal, outerSignal) {
  if (budgetSignal?.aborted && !outerSignal?.aborted) return true;
  if (!error) return false;
  return error.name === 'TimeoutError' || error.code === 'ETIMEDOUT';
}

// 四条一批同时试，整体设 6s 上限；最先确认可用的胜出，同时取消同批其余请求。
// 首批全超时（常见于地区封锁）或总预算耗尽时提前降级返回第一条，标明 verified: false。
async function firstPlayable(lines, params, fetchText, outerSignal, { budgetMs = FIRST_PLAYABLE_BUDGET_MS } = {}) {
  const tooHigh = [];
  const startedAt = Date.now();
  const effectiveBudgetMs = Number.isFinite(budgetMs) ? Math.max(0, budgetMs) : FIRST_PLAYABLE_BUDGET_MS;
  if (effectiveBudgetMs <= 0) {
    if (outerSignal?.aborted) throw outerSignal.reason || new DOMException('Aborted', 'AbortError');
    return { ...lines[0], verified: false, stream: null };
  }
  const budget = combineSignal(effectiveBudgetMs, outerSignal);
  try {
    for (let start = 0; start < Math.min(lines.length, 8); start += 4) {
      if (outerSignal?.aborted) throw outerSignal.reason || new DOMException('Aborted', 'AbortError');
      const remainingMs = effectiveBudgetMs - (Date.now() - startedAt);
      if (remainingMs <= 0 || budget.signal?.aborted) break;
      const controller = new AbortController();
      const { signal, cleanup } = combineSignal(budget.signal, controller.signal);
      let hlsAttempts = 0;
      let timedOutAttempts = 0;
      const hopBudgetMs = Math.min(PLAYLIST_TOTAL_TIMEOUT_MS, remainingMs);
      const tries = lines.slice(start, start + 4).map(async line => {
        const { url } = line.episodes[line.at];
        if (!isHlsUrl(url)) throw new Error('不是播放列表');
        hlsAttempts++;
        try {
          const ready = {
            ...line,
            verified: true,
            stream: await loadPlaylist(url, params.max_height, fetchText, signal, { totalTimeoutMs: hopBudgetMs })
          };
          if (fitsHeight(ready, params.max_height)) return ready;
          tooHigh.push(ready);
          throw new Error('清晰度超过上限');
        } catch (error) {
          if (isTimeoutFailure(error, budget.signal, outerSignal)) {
            timedOutAttempts++;
          }
          throw error;
        }
      });
      try {
        return await Promise.any(tries);
      } catch {
        // 首批全部 HLS 探测均超时且未发现超清晰度备选：判定上游地区阻断/拥塞，提前降级返回
        if (hlsAttempts > 0 && timedOutAttempts === hlsAttempts && tooHigh.length === 0) {
          break;
        }
      } finally {
        controller.abort();
        cleanup();
      }
    }
  } finally {
    budget.cleanup();
  }
  if (outerSignal?.aborted) throw outerSignal.reason || new DOMException('Aborted', 'AbortError');
  return tooHigh.sort((a, b) => a.stream.height - b.stream.height)[0] || { ...lines[0], verified: false, stream: null };
}

function buildNextExclude(excluded, itemId, maxLen = MAX_EXCLUDE_LENGTH) {
  const ids = [];
  for (const value of excluded) {
    if (value && value !== itemId) ids.push(value);
  }
  ids.push(itemId);
  const kept = [];
  let totalLen = 0;
  for (let i = ids.length - 1; i >= 0; i--) {
    const entry = ids[i];
    const added = entry.length + (kept.length ? 1 : 0);
    if (totalLen + added > maxLen) break;
    kept.push(entry);
    totalLen += added;
  }
  return kept.reverse().join(',');
}

function buildSwitchLinePath(itemId, info, episodes, at, extra, nextExclude) {
  const validYear = validApiYear(info.year);
  const validKind = KINDS.includes(info.kind) ? info.kind : null;
  const fallbackTitle = info.title && info.title.length <= 60 ? info.title : null;
  const rawEpisodeName = String(episodes?.[at]?.name || '').trim();
  const fallbackEpisode = rawEpisodeName && rawEpisodeName.length <= 40 ? rawEpisodeName : null;
  return buildQueryPath('/play', {
    id: itemId,
    index: at + 1,
    ...(fallbackTitle
      ? {
          fallback_title: fallbackTitle,
          fallback_year: validYear,
          fallback_kind: validKind,
          fallback_episode: fallbackEpisode
        }
      : {}),
    ...extra,
    exclude: nextExclude
  });
}

function playback({ item, episodes, at, stream, verified }, params, excluded) {
  const itemId = catalog.idOf(item);
  const { url } = episodes[at];
  const hls = isHlsUrl(url);
  const extra = { max_height: params.max_height };
  const episode = index => episodes[index] && { index: index + 1, name: episodes[index].name || `第${index + 1}集` };
  const link = index => episodes[index] ? { ...episode(index), play_path: buildQueryPath('/play', { id: itemId, index: index + 1, ...extra }) } : null;
  const { source_ids, ...info } = catalog.summarize([item]);
  const nextExclude = buildNextExclude(excluded, itemId);
  return {
    id: itemId, title: info.title, year: info.year, kind: info.kind, source: SITES[item.source].name,
    poster_path: info.poster_path,
    episode: { ...episode(at), total: episodes.length },
    next: link(at + 1), previous: link(at - 1),
    stream: {
      type: hls ? 'hls' : 'file',
      verified,
      playlist_path: hls ? buildQueryPath('/playlist', { id: itemId, index: at + 1, ...extra }) : null,
      direct_url: url,
      ads_removed_seconds: stream?.adSeconds ?? null,
      duration_seconds: stream?.seconds ?? null,
      height: stream?.height ?? null
    },
    switch_line_path: buildSwitchLinePath(itemId, info, episodes, at, extra, nextExclude)
  };
}

async function playlist(params, { fetchText, signal }) {
  const item = await fetchItem(params.id, fetchText, signal);
  const episodes = catalog.episodesOf(item);
  const entry = episodes[params.index - 1];
  if (!entry) throw episodeMissing(item, episodes);
  if (!isHlsUrl(entry.url)) throw new ApiError(404, 'not_hls', '这条线路是整个视频文件，没有播放列表', '直接播放 play 返回的 direct_url');
  let result;
  try { result = await loadPlaylist(entry.url, params.max_height, fetchText, signal); } catch (error) {
    throw new ApiError(502, 'playlist_unavailable', '服务器取不到这条线路的播放列表', '多半是资源站不让服务器所在地区访问：直接播放 play 返回的 direct_url（可能带广告），放不了再请求 switch_line_path 换线路',
      { detail: String(error?.message || '').slice(0, 120) });
  }
  return new Response(result.content, { headers: { 'content-type': M3U8_CONTENT_TYPE, 'x-ads-removed-seconds': String(result.adSeconds) } });
}

const doubanUpstream = error => new ApiError(502, 'upstream_unavailable', '豆瓣推荐服务暂时没有响应', '稍后重试一次；豆瓣故障不影响 search、detail 和 play', { detail: String(error?.message || '').slice(0, 120) });

async function poster(params, { fetchText, fetchBinary, signal }) {
  if (Boolean(params.id) === Boolean(params.douban_id)) {
    throw new ApiError(400, 'invalid_parameter', 'id 和 douban_id 要给且只能给一个', ROUTES['/poster'].params.douban_id.description);
  }
  const response = await loadPoster(params, { fetchText, fetchBinary, signal });
  if (!response) {
    throw new ApiError(404, 'poster_unavailable', '暂时取不到这张海报', '可以不显示海报或使用客户端默认占位样式');
  }
  return response;
}

async function browse(params, { fetchText, signal }) {
  if (params.min_rating !== null && params.max_rating !== null && params.min_rating > params.max_rating) {
    throw new ApiError(400, 'invalid_parameter', 'min_rating 不能大于 max_rating');
  }
  const allowedGenres = getAllowedGenresForKind(params.kind);
  const genres = splitCommaList(params.genre, 6);
  if (genres.length > 5) {
    throw new ApiError(400, 'invalid_parameter', 'genre 最多同时指定 5 个');
  }
  for (const value of genres) {
    if (!allowedGenres.includes(value)) {
      throw new ApiError(400, 'invalid_parameter', `${params.kind}的 genre 不支持「${value}」`, `可选：${allowedGenres.join('、')}`);
    }
  }
  const excludeGenres = splitCommaList(params.exclude_genre, 11);
  if (excludeGenres.length > 10) {
    throw new ApiError(400, 'invalid_parameter', 'exclude_genre 最多指定 10 个');
  }
  if (params.region) {
    const allowedRegions = getAllowedRegionsForKind(params.kind);
    if (!allowedRegions.includes(params.region)) {
      throw new ApiError(400, 'invalid_parameter', `${params.kind}的 region 不支持「${params.region}」`, `可选：${allowedRegions.join('、')}`);
    }
  }
  if (params.year) {
    const allowedYears = DoubanFilter.yearOptions();
    if (!allowedYears.includes(params.year)) {
      throw new ApiError(400, 'invalid_parameter', `${params.kind}的 year 不支持「${params.year}」`, `可选：${allowedYears.join('、')}`);
    }
  }
  try {
    return await browseDouban(params, { fetchText, signal });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw doubanUpstream(error);
  }
}

async function charts(params, { fetchText, signal }) {
  if (!params.name) return listCharts();
  try {
    const result = await getChart(params, { fetchText, signal });
    if (!result) throw new ApiError(400, 'invalid_parameter', `不支持榜单「${params.name}」`, `可选：${CHART_NAMES.join('、')}`);
    return result;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw doubanUpstream(error);
  }
}

async function similar(params, { fetchText, signal }) {
  if (Boolean(params.douban_id) === Boolean(params.title)) {
    throw new ApiError(400, 'invalid_parameter', 'douban_id 和 title 要给且只能给一个');
  }
  try {
    const result = await getSimilar(params, { fetchText, signal });
    if (result?.notFound) {
      const msg = params.douban_id
        ? `豆瓣上没有找到编号 ${params.douban_id} 对应的影片`
        : `豆瓣上没有找到《${params.title}》`;
      const hint = params.douban_id
        ? '检查 douban_id 是否正确，或改用 title 搜索'
        : '检查片名或带上 year 重试，也可以先用 browse 或 charts 拿到 douban_id';
      throw new ApiError(404, 'not_found', msg, hint);
    }
    if (result?.ambiguous) {
      throw new ApiError(
        409,
        'needs_choice',
        `豆瓣上找到 ${result.candidates.length} 部同名《${params.title}》`,
        '把候选念给用户确认，再请求选中候选的 similar_path 或传 douban_id',
        { candidates: result.candidates }
      );
    }
    return result;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw doubanUpstream(error);
  }
}

async function people(params, { fetchText, signal }) {
  if (Boolean(params.name) === Boolean(params.id)) {
    throw new ApiError(400, 'invalid_parameter', 'name 和 id 要给且只能给一个');
  }
  try {
    const result = await getPeopleWorks(params, { fetchText, signal });
    if (result?.notFound) {
      const msg = params.id
        ? `豆瓣上没有找到编号 ${params.id} 对应的影人`
        : `没有找到影人「${params.name}」`;
      const hint = params.id
        ? '检查影人 id 是否正确，或改用 name 重新查找'
        : '检查姓名是否准确，或换用完整译名重试';
      throw new ApiError(404, 'not_found', msg, hint);
    }
    if (result?.ambiguous) {
      throw new ApiError(409, 'needs_choice', `找到 ${result.candidates.length} 位同名或相近影人`, '把候选念给用户确认，再请求选中候选的 people_path', { candidates: result.candidates });
    }
    return result;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw doubanUpstream(error);
  }
}

async function info(params, { fetchText, signal }) {
  if (Boolean(params.douban_id) === Boolean(params.title)) {
    throw new ApiError(400, 'invalid_parameter', 'douban_id 和 title 要给且只能给一个');
  }
  try {
    const result = await getSubjectInfo(params, { fetchText, signal });
    if (result?.notFound) {
      const msg = params.douban_id
        ? `豆瓣上没有找到编号 ${params.douban_id} 对应的影片资料`
        : `没有找到《${params.title}》的豆瓣资料`;
      const hint = params.douban_id
        ? '检查 douban_id 是否正确，或改用 title 配合 year 重试'
        : '检查片名或带上 year 重试，也可以传 douban_id';
      throw new ApiError(404, 'not_found', msg, hint);
    }
    if (result?.ambiguous) {
      throw new ApiError(
        409,
        'needs_choice',
        `豆瓣上找到 ${result.candidates.length} 部同名《${params.title}》`,
        '把候选念给用户确认，再请求选中候选的 info_path 或传 douban_id',
        { candidates: result.candidates }
      );
    }
    return result;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw doubanUpstream(error);
  }
}

function filters(params) {
  return getFilters(params);
}

async function digest(value) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

async function authorize(request, url, apiKey, stealthMode = false) {
  if (apiKey.length < MIN_API_KEY_LENGTH) {
    throw new ApiError(503, 'api_disabled', 'API 没有开启', `在服务器上把环境变量 API_KEY 设为至少 ${MIN_API_KEY_LENGTH} 位的随机字符串`);
  }
  // 网址会留在日志和历史记录里：key 出现在网址里就拒绝，即使请求头也是对的
  for (const [name, value] of url.searchParams) {
    if (KEY_PARAMS.test(name) || name.includes(apiKey) || value.includes(apiKey)) {
      if (stealthMode) {
        throw new ApiError(401, 'unauthorized', 'Unauthorized');
      }
      throw new ApiError(401, 'key_in_url', 'key 不能写在网址里', '放进请求头：Authorization: Bearer <key>。写进过网址的 key 建议更换');
    }
  }
  const given = request.headers.get('x-api-key') || /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') || '')?.[1] || '';
  const [a, b] = await Promise.all([digest(given.trim()), digest(apiKey)]);
  if (a.reduce((diff, byte, i) => diff | (byte ^ b[i]), 0) !== 0) {
    if (stealthMode) {
      throw new ApiError(401, 'unauthorized', 'Unauthorized');
    }
    throw new ApiError(401, 'unauthorized', given ? 'key 不正确' : '请求头里没有 key', '请求头加上 Authorization: Bearer <key>（或 X-API-Key: <key>）');
  }
}

export async function handleApi(request, { apiKey = '', fetchText, fetchBinary, signal, stealthMode = false } = {}) {
  const reqSignal = signal ?? request.signal;
  const trimmedKey = String(apiKey).trim();
  if (isStealthApiHidden(stealthMode, trimmedKey)) {
    return new Response('Not Found', {
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      }
    });
  }
  let response;
  try {
    const url = new URL(request.url);
    await authorize(request, url, trimmedKey, stealthMode);
    if (request.method !== 'GET') {
      throw new ApiError(405, 'method_not_allowed', stealthMode ? 'Method Not Allowed' : 'API 只读，只接受 GET');
    }
    const path = url.pathname.replace(/^\/api\/v1(?=\/|$)/, '').replace(/\/+$/, '') || '/';
    if (!Object.hasOwn(ROUTES, path)) throw new ApiError(404, 'unknown_endpoint', '没有这个接口', '接口清单见 /api/v1，用法见 /api/v1/guide');
    const result = await ROUTES[path].run(readParams(ROUTES[path], url.searchParams, trimmedKey), { fetchText, fetchBinary, signal: reqSignal });
    response = result instanceof Response ? result : Response.json(result);
  } catch (error) {
    if (!(error instanceof ApiError) && !reqSignal?.aborted) console.error('点播 API 出错:', error);
    const known = error instanceof ApiError ? error : new ApiError(500, 'internal_error', stealthMode ? 'Internal Server Error' : '服务器内部错误');
    response = Response.json({ error: { code: known.code, message: known.message, ...(known.hint ? { hint: known.hint } : {}), ...known.extra } }, { status: known.status });
    if (known.status === 405) response.headers.set('allow', 'GET');
    if (known.status === 401) response.headers.set('www-authenticate', 'Bearer');
  }
  if (!response.headers.has('cache-control')) {
    response.headers.set('cache-control', 'no-store');
  }
  response.headers.set('x-content-type-options', 'nosniff');
  return response;
}
