import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { handleApi, ROUTES } from '../server-api/api.mjs';
import * as catalog from '../server-api/catalog.mjs';
import { clearDoubanCache } from '../server-api/douban.mjs';
import { clearPosterCache } from '../server-api/poster.mjs';
import { SITES } from '../server-api/shared.mjs';

const KEY = 'v1101-test-key-0123456789';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x03]);
const PLAYLIST = ['#EXTM3U', '#EXTINF:6,', 'seg1.ts', '#EXT-X-ENDLIST'].join('\n');
const q = params => `?${new URLSearchParams(params)}`;

async function call(path, {
  fetchText = async () => { throw new Error('unexpected fetchText'); },
  fetchBinary = async () => ({ bytes: JPEG, contentType: 'image/jpeg', status: 200, url: 'https://img.source.example/p.jpg' }),
  headers = { authorization: `Bearer ${KEY}` }
} = {}) {
  const response = await handleApi(new Request(`https://site.example/api/v1${path}`, { headers }), {
    apiKey: KEY,
    fetchText,
    fetchBinary
  });
  const text = await response.text();
  const ct = response.headers.get('content-type') || '';
  return {
    status: response.status,
    headers: response.headers,
    body: /json/.test(ct) ? JSON.parse(text) : text
  };
}

test.beforeEach(() => {
  catalog.clearCache();
  clearDoubanCache();
  clearPosterCache();
});

test('/charts lists all charts, paginates top250, filters family=1, and rejects invalid name', async () => {
  const index = await call('/charts');
  assert.equal(index.status, 200);
  const names = index.body.charts.map(c => c.name);
  for (const required of ['top250', 'showing', 'hot_movies', 'hot_tv', 'hot_variety', 'hot_anime', 'hot_documentary']) {
    assert.ok(names.includes(required), required);
  }
  assert.equal((await call('/charts?name=nope')).body.error.code, 'invalid_parameter');

  const fetchText = async url => {
    assert.match(url, /subject_collection\/movie_top250\/items/);
    return {
      body: JSON.stringify({
        total: 250,
        subject_collection_items: [
          { id: '1292052', type: 'movie', title: '肖申克的救赎', rating: { value: 9.7, count: 3300000 }, card_subtitle: '1994 / 美国 / 剧情 犯罪 / 弗兰克·德拉邦特 / 蒂姆·罗宾斯', description: '希望让人自由。', pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg' } },
          { id: '1292720', type: 'movie', title: '阿甘正传', rating: { value: 9.5, count: 2400000 }, card_subtitle: '1994 / 美国 / 剧情 爱情 / 罗伯特·泽米吉斯 / 汤姆·汉克斯', description: '生活就像一盒巧克力。', pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2.jpg' } }
        ]
      }),
      url
    };
  };

  const full = await call('/charts?name=top250&limit=2', { fetchText });
  assert.equal(full.status, 200);
  assert.equal(full.body.total, 250);
  assert.equal(full.body.results.length, 2);
  assert.equal(full.body.results[0].poster_path, '/api/v1/poster?douban_id=1292052');
  assert.equal(full.body.results[0].intro, '希望让人自由。');

  const fam = await call('/charts?name=top250&family=1&limit=2', { fetchText });
  assert.equal(fam.status, 200);
  assert.deepEqual(fam.body.results.map(r => r.title), ['阿甘正传']);
});

test('/browse splits fractional max_rating band on sort=score and refills past non-movie chart entries', async () => {
  const fetchText = async url => {
    const u = new URL(url);
    const range = u.searchParams.get('score_range');
    const sort = u.searchParams.get('sort');
    const start = Number(u.searchParams.get('start') || 0);

    if (range === '9,10' && sort === 'U') {
      return {
        body: JSON.stringify({
          total: 500,
          items: [
            { id: '9001', type: 'movie', title: '高分九点三', year: '2024', card_subtitle: '2024 / 美国 / 剧情 / A / B', rating: { value: 9.3, count: 100000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p93.jpg' } },
            { id: '9002', type: 'movie', title: '精准九点二', year: '2024', card_subtitle: '2024 / 美国 / 剧情 / A / B', rating: { value: 9.2, count: 200000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p92.jpg' } },
            { id: '9003', type: 'movie', title: '精准九点一', year: '2023', card_subtitle: '2023 / 日本 / 剧情 / A / B', rating: { value: 9.1, count: 150000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p91.jpg' } }
          ]
        }),
        url
      };
    }
    if (range === '8,9' && sort === 'S') {
      return {
        body: JSON.stringify({
          total: 500,
          items: [
            { id: '8001', type: 'movie', title: '整档九点零', year: '2022', card_subtitle: '2022 / 中国大陆 / 剧情 / C / D', rating: { value: 9.0, count: 300000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p90.jpg' } },
            { id: '8002', type: 'movie', title: '低于区间八点三', year: '2022', card_subtitle: '2022 / 美国 / 剧情 / C / D', rating: { value: 8.3, count: 50000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p83.jpg' } }
          ]
        }),
        url
      };
    }
    // Non-movie chart entry refill test
    if (start === 0) {
      return {
        body: JSON.stringify({
          total: 100,
          items: [
            { id: 'film_genre_35', type: 'chart', title: '评分最高纪录片' },
            { id: '35049467', type: 'movie', title: '纪录片一', year: '2003', card_subtitle: '2003 / 中国香港 / 纪录片 / 导 / 演', rating: { value: 9.8, count: 7000 } },
            { id: '35376944', type: 'movie', title: '纪录片二', year: '2012', card_subtitle: '2012 / 中国香港 / 纪录片 / 导 / 演', rating: { value: 9.8, count: 6000 } }
          ]
        }),
        url
      };
    }
    return {
      body: JSON.stringify({
        total: 100,
        items: [
          { id: '30468860', type: 'movie', title: '纪录片三', year: '1997', card_subtitle: '1997 / 中国香港 / 纪录片 / 导 / 演', rating: { value: 9.8, count: 5000 } }
        ]
      }),
      url
    };
  };

  const banded = await call('/browse?kind=电影&min_rating=8.5&max_rating=9.2&sort=score&limit=3', { fetchText });
  assert.equal(banded.status, 200);
  assert.deepEqual(banded.body.results.map(r => r.title), ['精准九点二', '精准九点一', '整档九点零']);
  assert.deepEqual(banded.body.results.map(r => r.rating), [9.2, 9.1, 9]);

  clearDoubanCache();
  const refilled = await call('/browse?kind=纪录片&sort=score&limit=3', { fetchText });
  assert.equal(refilled.status, 200);
  assert.equal(refilled.body.results.length, 3);
  assert.deepEqual(refilled.body.results.map(r => r.title), ['纪录片一', '纪录片二', '纪录片三']);
});

test('/similar supports douban_id and title+year, and returns 404 when unmatched', async () => {
  const fetchText = async url => {
    if (url.includes('/search/movie')) {
      const wd = new URL(url).searchParams.get('q');
      if (wd === '不存在的冷门片') return { body: JSON.stringify({ items: [] }), url };
      return {
        body: JSON.stringify({
          items: [{
            target_type: 'movie',
            target: { id: '1292052', type: 'movie', title: '肖申克的救赎', year: '1994', cover_url: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg' }
          }]
        }),
        url
      };
    }
    if (url.includes('/movie/1292052/recommendations')) {
      return {
        body: JSON.stringify([
          { id: '1292720', type: 'movie', title: '阿甘正传', rating: { value: 9.5, count: 2400000 }, card_subtitle: '1994 / 美国 / 剧情 爱情 / 罗伯特·泽米吉斯 / 汤姆·汉克斯', pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2.jpg' } },
          { id: '1291546', type: 'movie', title: '某犯罪片', rating: { value: 9.0, count: 100000 }, card_subtitle: '1995 / 美国 / 剧情 犯罪 / 某导 / 某演', pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p3.jpg' } }
        ]),
        url
      };
    }
    if (url.includes('/movie/1292052')) {
      return {
        body: JSON.stringify({ id: '1292052', type: 'movie', title: '肖申克的救赎', year: '1994', genres: ['剧情', '犯罪'], pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg' } }),
        url
      };
    }
    throw new Error(`unexpected ${url}`);
  };

  const byId = await call('/similar?douban_id=1292052&family=1&limit=5', { fetchText });
  assert.equal(byId.status, 200);
  assert.equal(byId.body.source.title, '肖申克的救赎');
  assert.deepEqual(byId.body.results.map(r => r.title), ['阿甘正传']);

  const byTitle = await call(`/similar${q({ title: '肖申克的救赎', year: '1994', limit: '5' })}`, { fetchText });
  assert.equal(byTitle.status, 200);
  assert.equal(byTitle.body.results.length, 2);

  const missing = await call(`/similar${q({ title: '不存在的冷门片' })}`, { fetchText });
  assert.equal(missing.status, 404);
  assert.equal(await call('/similar').then(r => r.body.error.code), 'invalid_parameter');
});

test('/people handles unambiguous lookup, role/sort/rating filters, and ambiguous 409 candidates', async () => {
  const fetchText = async url => {
    if (url.includes('subject_suggest')) return { body: '[]', url };
    if (url.includes('/search/movie') && url.includes(encodeURIComponent('宫崎骏'))) {
      return {
        body: JSON.stringify({
          items: [
            { target_type: 'movie', target: { id: '1291561', type: 'movie', title: '千与千寻', card_subtitle: '2001 / 日本 / 动画 / 宫崎骏 / 柊瑠美' } }
          ]
        }),
        url
      };
    }
    if (url.includes('/movie/1291561/credits')) {
      return {
        body: JSON.stringify({
          items: [
            { id: '1054439', name: '宫崎骏', roles: ['导演', '编剧'] }
          ]
        }),
        url
      };
    }
    if (url.includes('/celebrity/1054439/works')) {
      return {
        body: JSON.stringify({
          start: 0,
          count: 50,
          total: 3,
          works: [
            { roles: ['导演', '编剧'], work: { id: '1291561', type: 'movie', title: '千与千寻', year: '2001', genres: ['动画', '奇幻'], rating: { value: 9.4, count: 2500000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg' } } },
            { roles: ['演员 - 自己'], work: { id: '4167113', type: 'movie', title: '久石让音乐会', year: '2008', genres: ['纪录片', '音乐'], rating: { value: 9.7, count: 15000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2.jpg' } } },
            { roles: ['导演'], work: { id: '1291583', type: 'movie', title: '天空之城', year: '1986', genres: ['动画', '冒险'], rating: { value: 9.2, count: 900000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p3.jpg' } } }
          ]
        }),
        url
      };
    }
    // Ambiguous name: 张伟 (two distinct IDs)
    if (url.includes('/search/movie') && url.includes(encodeURIComponent('张伟'))) {
      return {
        body: JSON.stringify({
          items: [
            { target_type: 'movie', target: { id: '500001', type: 'movie', title: '熊出没', card_subtitle: '2015 / 中国大陆 / 动画 / 丁亮 / 张伟' } },
            { target_type: 'tv', target: { id: '500002', type: 'tv', title: '亮剑', card_subtitle: '2005 / 中国大陆 / 战争 / 陈健 / 张伟' } }
          ]
        }),
        url
      };
    }
    if (url.includes('/movie/500001/credits')) {
      return { body: JSON.stringify({ items: [{ id: '1336920', name: '张伟', roles: ['配音', '演员'] }] }), url };
    }
    if (url.includes('/movie/500002/credits')) {
      return { body: JSON.stringify({ items: [{ id: '1448668', name: '张伟', roles: ['演员', '副导演'] }] }), url };
    }
    if (url.includes('/celebrity/1336920/works')) {
      return {
        body: JSON.stringify({
          start: 0,
          count: 50,
          total: 1,
          works: [
            { roles: ['配音'], work: { id: '26220731', type: 'movie', title: '熊出没之雪岭熊风', year: '2015', genres: ['喜剧', '动画'], rating: { value: 8.5, count: 50000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p4.jpg' } } }
          ]
        }),
        url
      };
    }
    throw new Error(`unexpected ${url}`);
  };

  const single = await call(`/people${q({ name: '宫崎骏', role: '导演', sort: 'score', min_rating: '9.0' })}`, { fetchText });
  assert.equal(single.status, 200);
  assert.equal(single.body.person.id, '1054439');
  assert.deepEqual(single.body.results.map(r => r.title), ['千与千寻', '天空之城']);
  assert.equal(single.body.results[0].poster_path, '/api/v1/poster?douban_id=1291561');

  const ambig = await call(`/people${q({ name: '张伟', role: '演员' })}`, { fetchText });
  assert.equal(ambig.status, 409);
  assert.equal(ambig.body.error.code, 'needs_choice');
  assert.equal(ambig.body.error.candidates.length, 2);
  assert.match(ambig.body.error.candidates[0].people_path, /^\/api\/v1\/people\?id=1336920/);

  const chosen = await call(ambig.body.error.candidates[0].people_path.replace('/api/v1', ''), { fetchText });
  assert.equal(chosen.status, 200);
  assert.deepEqual(chosen.body.results.map(r => r.title), ['熊出没之雪岭熊风']);
});

test('/info returns full metadata independently of video sources, and /filters requires zero upstream calls', async () => {
  const filters = await call('/filters');
  assert.equal(filters.status, 200);
  assert.equal(filters.body.kinds.length, 5);
  assert.ok(filters.body.family_excluded_genres.includes('恐怖'));
  assert.ok(filters.body.charts.length >= 7);

  const singleFilter = await call(`/filters${q({ kind: '动漫' })}`);
  assert.equal(singleFilter.status, 200);
  assert.equal(singleFilter.body.kinds.length, 1);
  assert.equal(singleFilter.body.kinds[0].kind, '动漫');

  const fetchText = async url => {
    if (url.includes('/movie/1292052')) {
      return {
        body: JSON.stringify({
          id: '1292052',
          type: 'movie',
          title: '肖申克的救赎',
          aka: ['月黑高飞(港)', 'The Shawshank Redemption'],
          year: '1994',
          countries: ['美国'],
          genres: ['剧情', '犯罪'],
          directors: [{ name: '弗兰克·德拉邦特' }],
          actors: [{ name: '蒂姆·罗宾斯' }, { name: '摩根·弗里曼' }],
          durations: ['142分钟'],
          rating: { value: 9.7, count: 3377132 },
          intro: '希望让人自由。一场谋杀案使银行家安迪蒙冤入狱。',
          pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg' }
        }),
        url
      };
    }
    throw new Error('must not touch video sources');
  };

  const info = await call('/info?douban_id=1292052', { fetchText });
  assert.equal(info.status, 200);
  assert.deepEqual(info.body.aka, ['月黑高飞(港)', 'The Shawshank Redemption']);
  assert.deepEqual(info.body.durations, ['142分钟']);
  assert.equal(info.body.rating_count, 3377132);
  assert.equal(info.body.intro, '希望让人自由。');
  assert.equal(info.body.poster_path, '/api/v1/poster?douban_id=1292052');
  assert.equal(info.body.similar_path, '/api/v1/similar?douban_id=1292052');
});

test('Douban outage returns 502 with hint on all discovery routes while search/play/resource-poster keep working', async () => {
  const fetchText = async url => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (source) {
      return {
        body: JSON.stringify({
          list: [{
            vod_id: 77,
            vod_name: '稳定测试片',
            vod_year: '2024',
            type_name: '动作片',
            vod_pic: 'https://img.source.example/77.jpg',
            vod_play_from: 'm3u8',
            vod_play_url: 'HD$https://cdn.example/77/index.m3u8'
          }]
        }),
        url
      };
    }
    if (url.includes('cdn.example')) return { body: PLAYLIST, url };
    throw new Error('douban 500');
  };

  for (const ep of ['/browse', '/charts?name=top250', '/similar?douban_id=1292052', '/people?id=1054439', '/info?douban_id=1292052']) {
    const res = await call(ep, { fetchText });
    assert.equal(res.status, 502, ep);
    assert.equal(res.body.error.code, 'upstream_unavailable', ep);
    assert.ok(res.body.error.hint, ep);
  }

  assert.equal((await call('/search?q=稳定测试片', { fetchText })).status, 200);
  assert.equal((await call('/play?title=稳定测试片&year=2024', { fetchText })).status, 200);
  assert.equal((await call('/poster?id=ysgc:77', { fetchText })).status, 200);
});

test('guide, openapi.json, and Workers boundary cover every route in v1.10.1', async () => {
  const guide = (await call('/guide')).body;
  const spec = (await call('/openapi.json')).body;
  for (const path of ['/play', '/search', '/detail', '/browse', '/poster', '/charts', '/similar', '/people', '/info', '/filters']) {
    assert.ok(guide.includes(`/api/v1${path}`), path);
    assert.ok(spec.paths[`/api/v1${path}`], path);
  }
  assert.equal(Object.keys(spec.paths).length, Object.keys(ROUTES).length);
  assert.ok(spec.paths['/api/v1/people'].get.responses['409']);
  for (const file of ['server-api/douban.mjs', 'server-api/poster.mjs', 'server-api/api.mjs', 'server-api/docs.mjs', 'server-api/catalog.mjs']) {
    const src = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"]node:/, file);
  }
});
