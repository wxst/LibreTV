import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { handleApi } from '../server-api/api.mjs';
import * as catalog from '../server-api/catalog.mjs';
import {
  clearDoubanCache,
  isDefaultDoubanPoster,
  normalizeDoubanPosterUrl,
  oneSentenceIntro
} from '../server-api/douban.mjs';
import { clearPosterCache, detectImageMime, POSTER_MAX_BYTES } from '../server-api/poster.mjs';
import { fetchBinary } from '../server-api/node-fetch.mjs';
import { fetchWebBinary } from '../server-api/web-fetch.mjs';
import { SITES } from '../server-api/shared.mjs';

const KEY = 'v110-test-key-0123456789';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x03]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50]);
const HTML_FAKE = new TextEncoder().encode('<!DOCTYPE html><html><body>not an image</body></html>');
const SVG_FAKE = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const GIF_FAKE = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00]);
const PLAYLIST = ['#EXTM3U', '#EXTINF:6,', 'seg1.ts', '#EXT-X-ENDLIST'].join('\n');

const q = params => `?${new URLSearchParams(params)}`;

async function call(path, {
  fetchText = async () => { throw new Error('unexpected fetchText'); },
  fetchBinary = async () => { throw new Error('unexpected fetchBinary'); },
  headers = { authorization: `Bearer ${KEY}` },
  method = 'GET'
} = {}) {
  const response = await handleApi(new Request(`https://site.example/api/v1${path}`, { method, headers }), {
    apiKey: KEY,
    fetchText,
    fetchBinary
  });
  const contentType = response.headers.get('content-type') || '';
  if (contentType.startsWith('image/')) {
    return {
      status: response.status,
      headers: response.headers,
      bytes: new Uint8Array(await response.arrayBuffer())
    };
  }
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: /json/.test(contentType) ? JSON.parse(text) : text
  };
}

function makeVodItem(id, name, extra = {}) {
  return {
    vod_id: id,
    vod_name: name,
    vod_year: '2024',
    type_name: '科幻片',
    vod_pic: 'https://img.source.example/poster/1.jpg',
    vod_play_from: 'm3u8',
    vod_play_url: `HD$https://cdn.example/v${id}/index.m3u8`,
    ...extra
  };
}

function makeSourceFetcher(rows, doubanHandler = () => { throw new Error('douban down'); }) {
  return async (url, opts) => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (source) {
      if (rows === 'down') throw new Error('source down');
      const query = new URL(url).searchParams;
      const list = (rows[source] || []).filter(item =>
        query.has('ids')
          ? String(item.vod_id) === query.get('ids')
          : `${item.vod_name}${item.vod_sub || ''}`.includes(query.get('wd'))
      );
      return { body: JSON.stringify({ list }), url };
    }
    if (url.includes('m.douban.com')) {
      return doubanHandler(url, opts);
    }
    if (url.includes('cdn.example')) {
      return { body: PLAYLIST, url };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
}

test.beforeEach(() => {
  catalog.clearCache();
  clearDoubanCache();
  clearPosterCache();
});

test('poster_path is present on search, detail, play, and 409 choices (null when missing)', async () => {
  const fetchText = makeSourceFetcher({
    ysgc: [
      makeVodItem(101, '星际远征', { vod_year: '2023', vod_pic: 'https://img.source.example/p101.jpg' }),
      makeVodItem(102, '星际远征', { vod_year: '2018', vod_pic: '' })
    ]
  });

  const searchRes = await call(`/search${q({ q: '星际远征' })}`, { fetchText });
  assert.equal(searchRes.status, 200);
  assert.equal(searchRes.body.results[0].poster_path, '/api/v1/poster?id=ysgc%3A101');
  assert.equal(searchRes.body.results[1].poster_path, null);

  const detailWith = await call(`/detail${q({ id: 'ysgc:101' })}`, { fetchText });
  assert.equal(detailWith.body.poster_path, '/api/v1/poster?id=ysgc%3A101');
  const detailWithout = await call(`/detail${q({ id: 'ysgc:102' })}`, { fetchText });
  assert.equal(detailWithout.body.poster_path, null);

  const play409 = await call(`/play${q({ title: '星际远征' })}`, { fetchText });
  assert.equal(play409.status, 409);
  assert.equal(play409.body.error.choices[0].poster_path, '/api/v1/poster?id=ysgc%3A101');
  assert.equal(play409.body.error.choices[1].poster_path, null);

  const playOk = await call(`/play${q({ title: '星际远征', year: '2023' })}`, { fetchText });
  assert.equal(playOk.status, 200);
  assert.equal(playOk.body.poster_path, '/api/v1/poster?id=ysgc%3A101');
});

test('/poster validates params and rejects arbitrary URLs, invalid width, and invalid douban_id', async () => {
  assert.equal((await call('/poster?url=https://evil.example/a.jpg')).body.error.code, 'unknown_parameter');
  assert.equal((await call('/poster')).body.error.code, 'invalid_parameter');
  assert.equal((await call('/poster?id=ysgc:1&douban_id=1292052')).body.error.code, 'invalid_parameter');
  assert.equal((await call('/poster?douban_id=abc')).body.error.code, 'invalid_parameter');
  assert.equal((await call('/poster?douban_id=12')).body.error.code, 'invalid_parameter');
  assert.equal((await call('/poster?douban_id=1292052&width=100')).body.error.code, 'invalid_parameter');
  assert.equal((await call('/poster?douban_id=1292052&width=900')).body.error.code, 'invalid_parameter');
  assert.equal((await call('/poster?id=http://127.0.0.1/a.jpg')).body.error.code, 'invalid_id');
});

test('/poster checks magic bytes, blocks fake/oversized images, rewrites Douban width, and sets cache header', async () => {
  assert.equal(detectImageMime(JPEG), 'image/jpeg');
  assert.equal(detectImageMime(PNG), 'image/png');
  assert.equal(detectImageMime(WEBP), 'image/webp');
  assert.equal(detectImageMime(HTML_FAKE), null);
  assert.equal(detectImageMime(SVG_FAKE), null);
  assert.equal(detectImageMime(GIF_FAKE), null);
  assert.equal(isDefaultDoubanPoster('https://img3.doubanio.com/f/movie/30c6263b6db26d055cbbe73fe653e29014142ea3/pics/movie/movie_default_large.png'), true);
  assert.equal(
    normalizeDoubanPosterUrl('https://qnmob3-sign.doubanio.com/view/photo/large/public/p2557573348.jpg?sa_cv=1', 480),
    'https://img3.doubanio.com/view/photo/m_ratio_poster/public/p2557573348.jpg'
  );
  assert.equal(
    normalizeDoubanPosterUrl('https://img3.doubanio.com/view/photo/l_ratio_poster/public/p2557573348.jpg', 240),
    'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2557573348.jpg'
  );

  const requestedUrls = [];
  const requestedReferers = [];
  const fetchText = makeSourceFetcher({}, url => {
    if (url.includes('/movie/1292052')) {
      return {
        body: JSON.stringify({
          id: '1292052',
          type: 'movie',
          title: '肖申克的救赎',
          pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2936346968.jpg' }
        }),
        url
      };
    }
    throw new Error('not found');
  });

  const fetchBin = async (url, opts) => {
    requestedUrls.push(url);
    requestedReferers.push(opts.referer);
    if (url.includes('m_ratio_poster')) {
      return { bytes: WEBP, contentType: 'application/octet-stream', url, status: 200 };
    }
    return { bytes: PNG, contentType: 'image/png', url, status: 200 };
  };

  const small = await call('/poster?douban_id=1292052&width=240', { fetchText, fetchBinary: fetchBin });
  assert.equal(small.status, 200);
  assert.equal(small.headers.get('content-type'), 'image/png');
  assert.equal(small.headers.get('cache-control'), 'private, max-age=3600');
  assert.equal(small.headers.get('x-poster-source'), 'douban');
  assert.equal(requestedReferers[0], 'https://m.douban.com/movie/');
  assert.match(requestedUrls[0], /s_ratio_poster/);

  const medium = await call('/poster?douban_id=1292052&width=480', { fetchText, fetchBinary: fetchBin });
  assert.equal(medium.status, 200);
  assert.equal(medium.headers.get('content-type'), 'image/webp');
  assert.match(requestedUrls[1], /m_ratio_poster/);

  // Cache hit does not refetch binary
  const cached = await call('/poster?douban_id=1292052&width=480', {
    fetchText,
    fetchBinary: async () => { throw new Error('should hit cache'); }
  });
  assert.equal(cached.status, 200);
  assert.deepEqual(cached.bytes, WEBP);

  // Fake image bytes & oversized payload -> 404 poster_unavailable (never placeholder, no-store)
  for (const payload of [HTML_FAKE, SVG_FAKE, GIF_FAKE, new Uint8Array(POSTER_MAX_BYTES + 1)]) {
    clearPosterCache();
    const bad = await call('/poster?douban_id=1292052&width=240', {
      fetchText,
      fetchBinary: async () => ({ bytes: payload, contentType: 'image/jpeg', status: 200, url: 'https://img3.doubanio.com/x.jpg' })
    });
    assert.equal(bad.status, 404);
    assert.equal(bad.body.error.code, 'poster_unavailable');
    assert.equal(bad.headers.get('cache-control'), 'no-store');
  }
});

test('/poster blocks SSRF targets and redirects via node-fetch and web-fetch', async t => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    res.end(JPEG);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const localUrl = `http://127.0.0.1:${server.address().port}/p.jpg`;
  t.after(() => { server.closeAllConnections(); server.close(); });

  await assert.rejects(fetchBinary(localUrl, { timeout: 2000 }));
  await assert.rejects(fetchBinary('http://169.254.169.254/latest/meta-data/', { timeout: 2000 }));
  await assert.rejects(fetchWebBinary(localUrl, { timeout: 2000 }));

  // Redirect hop to private IP must be blocked
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async url => {
    if (url.includes('public.example')) {
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret.jpg' } });
    }
    throw new Error('must not follow private redirect');
  };
  await assert.rejects(fetchWebBinary('https://public.example/poster.jpg', { timeout: 2000 }));

  // Stream exceeding 2 MiB must cancel immediately in fetchWebBinary
  let cancelled = false;
  globalThis.fetch = async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(512 * 1024)); },
    cancel() { cancelled = true; }
  }), { status: 200, headers: { 'content-type': 'image/jpeg' } });
  await assert.rejects(fetchWebBinary('https://public.example/huge.jpg', { timeout: 2000, maxBytes: POSTER_MAX_BYTES }), /内容过大/);
  assert.equal(cancelled, true);

  // Source vod_pic pointing to private IP triggers fallback or 404 (never requests private IP)
  const fetchText = makeSourceFetcher({
    ysgc: [makeVodItem(77, '私网测试片', { vod_pic: 'http://127.0.0.1/admin.jpg' })]
  });
  let binaryCalls = 0;
  const res = await call('/poster?id=ysgc:77', {
    fetchText,
    fetchBinary: async () => { binaryCalls++; return { bytes: JPEG, status: 200 }; }
  });
  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, 'poster_unavailable');
  assert.equal(binaryCalls, 0);
});

test('/poster?id falls back strictly to Douban by title+year and avoids wrong matches', async () => {
  const fetchText = makeSourceFetcher(
    {
      ffzy: [
        makeVodItem(10, '流浪地球2', { vod_year: '2023', vod_pic: 'https://dead.ffzy.example/10.jpg' }),
        makeVodItem(11, '重名影片', { vod_year: '2022', vod_pic: 'https://dead.ffzy.example/11.jpg' }),
        makeVodItem(12, '无年份重名片', { vod_year: '', vod_pic: 'https://dead.ffzy.example/12.jpg' })
      ]
    },
    url => {
      if (url.includes(encodeURIComponent('流浪地球2'))) {
        return {
          body: JSON.stringify({
            items: [{
              target_type: 'movie',
              target: {
                id: '35267208',
                type: 'movie',
                title: '流浪地球2',
                year: '2023',
                card_subtitle: '2023 / 中国大陆 / 科幻 冒险 / 郭帆 / 吴京 刘德华',
                cover_url: 'https://qnmob3-sign.doubanio.com/view/photo/large/public/p2885955777.jpg?sa_cv=x'
              }
            }]
          }),
          url
        };
      }
      if (url.includes(encodeURIComponent('重名影片'))) {
        return {
          body: JSON.stringify({
            items: [{
              target_type: 'movie',
              target: { id: '200001', type: 'movie', title: '重名影片', year: '2015', cover_url: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg' }
            }]
          }),
          url
        };
      }
      return {
        body: JSON.stringify({
          items: [
            { target_type: 'movie', target: { id: '300001', type: 'movie', title: '无年份重名片', year: '2010', cover_url: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2.jpg' } },
            { target_type: 'movie', target: { id: '300002', type: 'movie', title: '无年份重名片', year: '2024', cover_url: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p3.jpg' } }
          ]
        }),
        url
      };
    }
  );

  const fetchBin = async (url, opts) => {
    if (url.includes('dead.ffzy.example')) throw new Error('timeout');
    assert.equal(opts.referer, 'https://m.douban.com/movie/');
    assert.match(url, /img3\.doubanio\.com\/view\/photo\/s_ratio_poster\/public\/p2885955777\.jpg/);
    return { bytes: JPEG, contentType: 'image/jpeg', url, status: 200 };
  };

  const ok = await call('/poster?id=ffzy:10', { fetchText, fetchBinary: fetchBin });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('x-poster-source'), 'douban_fallback');

  const wrongYear = await call('/poster?id=ffzy:11', { fetchText, fetchBinary: fetchBin });
  assert.equal(wrongYear.status, 404);
  assert.equal(wrongYear.body.error.code, 'poster_unavailable');

  const ambiguous = await call('/poster?id=ffzy:12', { fetchText, fetchBinary: fetchBin });
  assert.equal(ambiguous.status, 404);
  assert.equal(ambiguous.body.error.code, 'poster_unavailable');
});

test('/browse handles decimal score_range, multi-genre, exclude_genre, family=1, anime/doc, and pagination', async () => {
  const seenUrls = [];
  const page1 = [
    { id: '10001', type: 'movie', title: '家庭喜剧一', year: '2024', card_subtitle: '2024 / 美国 / 喜剧 动画 / 导演甲 / 演员甲', rating: { value: 8.6, count: 50000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg' }, comment: { comment: '随机脏话短评不能当简介' } },
    { id: '10002', type: 'movie', title: '评分不够片', year: '2024', card_subtitle: '2024 / 美国 / 喜剧 动画 / 导演乙 / 演员乙', rating: { value: 8.2, count: 40000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2.jpg' } },
    { id: '10003', type: 'movie', title: '电锯人', year: '2024', card_subtitle: '2024 / 日本 / 喜剧 动画 / 导演丙 / 演员丙', rating: { value: 9.0, count: 90000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p3.jpg' } },
    { id: '10004', type: 'movie', title: '犯罪喜剧片', year: '2024', card_subtitle: '2024 / 美国 / 喜剧 动画 犯罪 / 导演丁 / 演员丁', rating: { value: 8.9, count: 80000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p4.jpg' } },
    { id: '10005', type: 'movie', title: '排除类型片', year: '2024', card_subtitle: '2024 / 美国 / 喜剧 动画 恐怖 / 导演戊 / 演员戊', rating: { value: 8.8, count: 70000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p5.jpg' } }
  ];
  const page2 = [
    { id: '10006', type: 'movie', title: '家庭喜剧二', year: '2023', card_subtitle: '2023 / 日本 / 喜剧 动画 家庭 / 导演己 / 演员己', rating: { value: 8.9, count: 60000 }, description: '温暖治愈的家庭故事。第二句不要。', pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p6.jpg' } },
    { id: '10007', type: 'movie', title: '超分影片', year: '2023', card_subtitle: '2023 / 英国 / 喜剧 动画 / 导演庚 / 演员庚', rating: { value: 9.6, count: 10000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p7.jpg' } }
  ];

  const fetchText = async url => {
    seenUrls.push(url);
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.get('score_range'), '8,10', 'must send integer score_range to Douban');
    const start = Number(parsed.searchParams.get('start') || 0);
    return {
      body: JSON.stringify({ total: 48, items: start === 0 ? page1 : (start === 5 ? page2 : []) }),
      url
    };
  };

  const res = await call(`/browse${q({
    kind: '电影',
    genre: '喜剧,动画',
    exclude_genre: '恐怖',
    min_rating: '8.5',
    max_rating: '9.2',
    family: '1',
    limit: '2',
    page: '1'
  })}`, { fetchText });

  assert.equal(res.status, 200);
  assert.equal(seenUrls.length, 3, 'must auto-paginate across page 1, page 2, and confirm exhaustion on page 3');
  assert.equal(res.body.has_more, false);
  assert.deepEqual(res.body.results.map(x => x.title), ['家庭喜剧一', '家庭喜剧二']);
  assert.equal(res.body.results[0].intro, null, 'must never leak random comment as intro');
  assert.equal(res.body.results[1].intro, '温暖治愈的家庭故事。');
  assert.equal(oneSentenceIntro('第一句！第二句。'), '第一句！');

  // Validation: min_rating > max_rating
  assert.equal((await call('/browse?min_rating=9&max_rating=7', { fetchText })).body.error.code, 'invalid_parameter');

  // Anime and documentary kinds
  clearDoubanCache();
  const animeUrls = [];
  await call('/browse?kind=动漫&genre=治愈', {
    fetchText: async url => {
      animeUrls.push(url);
      return { body: JSON.stringify({ total: 10, items: [] }), url };
    }
  });
  assert.match(animeUrls[0], /\/tv\/recommend\?/);
  assert.match(decodeURIComponent(animeUrls[0]), /动画/);

  clearDoubanCache();
  const docUrls = [];
  await call('/browse?kind=纪录片&genre=自然', {
    fetchText: async url => {
      docUrls.push(url);
      return { body: JSON.stringify({ total: 10, items: [] }), url };
    }
  });
  assert.match(docUrls[0], /\/movie\/recommend\?/);
  assert.match(decodeURIComponent(docUrls[0]), /纪录片/);
});

test('/browse playable=1 caps concurrency, filters unplayable items, and marks partial on timeout', async () => {
  const candidates = Array.from({ length: 6 }, (_, i) => ({
    id: String(20000 + i),
    type: 'movie',
    title: `可播测试${i}`,
    year: '2024',
    card_subtitle: '2024 / 中国大陆 / 喜剧 / 导演 / 演员',
    rating: { value: 8.5, count: 1000 },
    pic: { normal: `https://img3.doubanio.com/view/photo/s_ratio_poster/public/p${i}.jpg` }
  }));

  const seenTitles = new Set();
  let activeTitles = 0;
  let maxActiveTitles = 0;
  const fetchText = async url => {
    if (url.includes('m.douban.com')) {
      return { body: JSON.stringify({ total: 6, items: candidates }), url };
    }
    const wd = new URL(url).searchParams.get('wd') || '';
    const isNewTitle = !seenTitles.has(wd);
    if (isNewTitle) {
      seenTitles.add(wd);
      activeTitles++;
      maxActiveTitles = Math.max(maxActiveTitles, activeTitles);
    }
    await new Promise(resolve => setTimeout(resolve, 25));
    if (isNewTitle) {
      activeTitles--;
    }
    const ok = wd === '可播测试1' || wd === '可播测试4';
    return {
      body: JSON.stringify({ list: ok ? [makeVodItem(99, wd, { vod_year: '2024' })] : [] }),
      url
    };
  };

  const res = await call('/browse?playable=1&limit=2', { fetchText });
  assert.equal(res.status, 200);
  assert.equal(res.body.partial, false);
  assert.deepEqual(res.body.results.map(x => x.title), ['可播测试1', '可播测试4']);
  assert.ok(maxActiveTitles <= 3, `expected <=3 concurrent title checks, got ${maxActiveTitles}`);
});

test('/browse playable=1 returns partial=true when budget expires', async () => {
  const candidates = Array.from({ length: 12 }, (_, i) => ({
    id: String(30000 + i),
    type: 'movie',
    title: `慢源测试${i}`,
    year: '2024',
    card_subtitle: '2024 / 中国大陆 / 喜剧 / 导演 / 演员',
    rating: { value: 8.5, count: 1000 },
    pic: { normal: `https://img3.doubanio.com/view/photo/s_ratio_poster/public/p${i}.jpg` }
  }));

  const origNow = Date.now;
  let clock = origNow();
  Date.now = () => clock;
  try {
    const fetchText = async url => {
      if (url.includes('m.douban.com')) {
        return { body: JSON.stringify({ total: 12, items: candidates }), url };
      }
      const wd = new URL(url).searchParams.get('wd') || '';
      if (wd === '慢源测试0') {
        return { body: JSON.stringify({ list: [makeVodItem(88, wd, { vod_year: '2024' })] }), url };
      }
      clock += 7000;
      return { body: JSON.stringify({ list: [] }), url };
    };
    const res = await call('/browse?playable=1&limit=3', { fetchText });
    assert.equal(res.status, 200);
    assert.equal(res.body.partial, true);
    assert.deepEqual(res.body.results.map(x => x.title), ['慢源测试0']);
  } finally {
    Date.now = origNow;
  }
});

test('Douban outage affects only Douban endpoints while search and play keep working', async () => {
  const fetchText = makeSourceFetcher({
    ysgc: [makeVodItem(55, '稳健影片', { vod_year: '2024' })]
  }, () => { throw new Error('HTTP 500'); });

  const b = await call('/browse', { fetchText });
  assert.equal(b.status, 502);
  assert.equal(b.body.error.code, 'upstream_unavailable');
  assert.match(b.body.error.hint, /search/);

  const s = await call('/search?q=稳健影片', { fetchText });
  assert.equal(s.status, 200);
  assert.equal(s.body.results[0].id, 'ysgc:55');

  const p = await call('/play?title=稳健影片&year=2024', { fetchText });
  assert.equal(p.status, 200);
  assert.equal(p.body.stream.verified, true);
});

test('new server-api modules have zero node:* imports for Cloudflare Workers compatibility', async () => {
  for (const file of ['server-api/douban.mjs', 'server-api/poster.mjs', 'server-api/api.mjs', 'server-api/catalog.mjs', 'server-api/http-utils.mjs', 'server-api/web-fetch.mjs']) {
    const src = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"]node:/, file);
  }
});
