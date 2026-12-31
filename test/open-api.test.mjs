import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import { handleApi, ROUTES } from '../server-api/api.mjs';
import { SITES } from '../server-api/shared.mjs';
import * as catalog from '../server-api/catalog.mjs';
import { fetchText as nodeFetch, isPrivateAddress } from '../server-api/node-fetch.mjs';
import { createServer, refreshSources } from '../server-api/standalone.mjs';
import http from 'node:http';
import { absolutize, loadPlaylist, pickVariant } from '../server-api/stream.mjs';

const KEY = 'unit-test-key-0123456789';
const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const row = (id, name, extra = {}) => ({ vod_id: id, vod_name: name, vod_year: '2024', type_name: '国产剧', vod_play_from: 'm3u8', vod_play_url: '第01集$https://cdn.example/a/1.m3u8#第02集$https://cdn.example/a/2.m3u8', ...extra });
const film = (id, name, extra = {}) => row(id, name, { type_name: '动作片', vod_play_url: `HD$https://cdn.example/f${id}/index.m3u8`, ...extra });
const PLAYLIST = ['#EXTM3U', '#EXT-X-KEY:METHOD=AES-128,URI="k.key"', '#EXTINF:6,', '0001.ts', '#EXTINF:6,', '/x/0002.ts', '#EXT-X-ENDLIST'].join('\n');

// rows: { 资源站代码: [条目] }；playlists: url => 文本或抛错
function upstream(rows, playlists = () => PLAYLIST) {
  const calls = [];
  const fetchText = async url => {
    calls.push(url);
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (!source) return { body: playlists(url), url };
    if (rows === 'down') throw new Error('timeout');
    const query = new URL(url).searchParams;
    const list = (rows[source] || []).filter(item => query.has('ids') ? String(item.vod_id) === query.get('ids') : `${item.vod_name}${item.vod_sub || ''}`.includes(query.get('wd')));
    return { body: JSON.stringify({ list }), url };
  };
  return { fetchText, calls };
}
async function call(path, { fetchText = async () => { throw new Error('不该联网'); }, headers = { authorization: `Bearer ${KEY}` }, method = 'GET', apiKey = KEY } = {}) {
  const response = await handleApi(new Request(`https://site.example/api/v1${path}`, { method, headers }), { apiKey, fetchText });
  const body = await response.text();
  return { status: response.status, headers: response.headers, body: /json/.test(response.headers.get('content-type')) ? JSON.parse(body) : body };
}
const q = params => `?${new URLSearchParams(params)}`;
test.beforeEach(() => catalog.clearCache());

test('the key is accepted only from a request header', async () => {
  assert.equal((await call('')).status, 200);
  assert.equal((await call('', { headers: { 'x-api-key': KEY } })).status, 200);
  assert.equal((await call('', { headers: {} })).body.error.code, 'unauthorized');
  assert.equal((await call('', { headers: { authorization: 'Bearer wrong' } })).status, 401);
  // 即使请求头正确，网址里带 key 也拒绝
  for (const name of ['key', 'api_key', 'apikey', 'API_KEY', 'token', 'access_token', 'auth', 'x-api-key', 'authorization']) {
    for (const headers of [{}, { authorization: `Bearer ${KEY}` }]) {
      const result = await call(q({ [name]: KEY }), { headers });
      assert.equal(result.status, 401, name);
      assert.equal(result.body.error.code, 'key_in_url', name);
    }
  }
  assert.equal((await call(`/search${q({ q: KEY })}`)).body.error.code, 'key_in_url');
});

test('the API stays off without a key of its own, and every endpoint needs it', async () => {
  for (const apiKey of ['', 'short']) assert.equal((await call('', { apiKey, headers: { authorization: `Bearer ${apiKey}` } })).body.error.code, 'api_disabled');
  for (const path of Object.keys(ROUTES)) assert.equal((await call(path, { headers: {} })).status, 401, path);
});

test('the API is GET only', async () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) assert.equal((await call('/search', { method })).status, 405, method);
});

test('parameters are checked and explained', async () => {
  assert.equal((await call('/search')).body.error.code, 'missing_parameter');
  assert.equal((await call('/search?wd=1')).body.error.code, 'unknown_parameter');
  assert.equal((await call('/search?q=a&limit=999')).body.error.code, 'invalid_parameter');
  assert.equal((await call('/nope')).body.error.code, 'unknown_endpoint');
  assert.equal((await call('/constructor')).body.error.code, 'unknown_endpoint');
  // 编号只能指向内置的资源站，不能塞网址
  for (const id of ['http://10.0.0.1/', 'constructor:1', 'ckzy:1', 'ffzy:1&x=2', 'ffzy:../1']) assert.equal((await call(`/detail${q({ id })}`)).body.error.code, 'invalid_id', id);
  assert.equal((await call(`/browse${q({ genre: '古装' })}`)).body.error.code, 'invalid_parameter');
});

test('search merges one title across sources and leaves out adult and commentary entries', async () => {
  const { fetchText } = upstream({
    ysgc: [row(1, '庆余年 第二季'), row(2, '庆余年解说', { type_name: '电影解说' })],
    ffzy: [row(3, '庆余年第二季', { vod_year: '2025' }), film(4, '庆余年第二季')],
    bfzy: [row(5, '庆余年伦理版', { type_name: '伦理片' })]
  });
  const { body } = await call(`/search${q({ q: '庆余年第2季' })}`, { fetchText });
  assert.deepEqual(body.results.map(item => [item.kind, item.lines]).sort(), [['剧集', 2], ['电影', 1]].sort());
  assert.ok(!Object.keys(SITES).includes('ckzy'));
});

test('play picks the episode by number and links next, previous and another line', async () => {
  const { fetchText } = upstream({ ysgc: [row(1, '庆余年第二季')], ffzy: [row(3, '庆余年第二季')] });
  const { status, body } = await call(`/play${q({ title: '庆余年第2季', episode: '2' })}`, { fetchText });
  assert.equal(status, 200);
  assert.deepEqual(body.episode, { index: 2, name: '第02集', total: 2 });
  assert.equal(body.next, null);
  assert.match(body.previous.play_path, /index=1$/);
  assert.equal(body.stream.verified, true);
  const other = await call(body.switch_line_path.replace('/api/v1', ''), { fetchText });
  assert.notEqual(other.body.id, body.id);
  assert.equal(other.body.episode.name, '第02集');
  assert.equal((await call(other.body.switch_line_path.replace('/api/v1', ''), { fetchText })).body.error.code, 'no_more_lines');
  assert.equal((await call(`/play${q({ title: '庆余年第二季', episode: '9' })}`, { fetchText })).body.error.code, 'episode_not_found');
  assert.equal((await call(`/play${q({ title: '庆余年第二季', episode: 'latest' })}`, { fetchText })).body.episode.index, 2);
});

test('play asks when several titles fit, and a year settles it', async () => {
  const { fetchText } = upstream({ ffzy: [film(1, '新世界', { vod_year: '2013' }), row(2, '新世界', { vod_year: '2020' })] });
  const asked = await call(`/play${q({ title: '新世界' })}`, { fetchText });
  assert.equal(asked.status, 409);
  assert.equal(asked.body.error.choices.length, 2);
  assert.equal((await call(`/play${q({ title: '新世界', year: '2020' })}`, { fetchText })).body.id, 'ffzy:2');
  assert.equal((await call(`/play${q({ title: '新世界', year: '2012' })}`, { fetchText })).body.id, 'ffzy:1');
  assert.equal((await call(`/play${q({ title: '新世' })}`, { fetchText })).status, 409, '不完全同名不自作主张');
});

test('a 剧情片 is a film, not a series', async () => {
  const { fetchText } = upstream({ ffzy: [film(1, '肖申克的救赎', { type_name: '剧情片' })], bfzy: [film(2, '肖申克的救赎', { type_name: '电影片' })], ysgc: [row(3, '某剧', { type_name: '古装剧情剧' })] });
  const { body } = await call(`/play${q({ title: '肖申克的救赎' })}`, { fetchText });
  assert.equal(body.kind, '电影');
  assert.equal((await call(`/search${q({ q: '某剧' })}`, { fetchText })).body.results[0].kind, '剧集');
});

test('a bare title means season one', async () => {
  const { fetchText } = upstream({ ffzy: [row(1, '庆余年第一季', { vod_year: '2019', vod_sub: '庆余年' }), row(2, '庆余年第二季')] });
  assert.equal((await call(`/play${q({ title: '庆余年' })}`, { fetchText })).body.id, 'ffzy:1');
});

test('a line the server cannot reach is still returned, marked unverified', async () => {
  const { fetchText } = upstream({ ffzy: [film(1, '流浪地球')] }, () => { throw new Error('HTTP 403'); });
  const { status, body } = await call(`/play${q({ title: '流浪地球' })}`, { fetchText });
  assert.equal(status, 200);
  assert.equal(body.stream.verified, false);
  assert.equal(body.stream.direct_url, 'https://cdn.example/f1/index.m3u8');
  assert.equal((await call(body.stream.playlist_path.replace('/api/v1', ''), { fetchText })).body.error.code, 'playlist_unavailable');
});

test('sources being down is not reported as a missing title', async () => {
  assert.equal((await call(`/play${q({ title: '流浪地球' })}`, upstream('down'))).body.error.code, 'upstream_unavailable');
  assert.equal((await call(`/play${q({ title: '流浪地球' })}`, upstream({}))).body.error.code, 'not_found');
});

test('episode names of every style are matched', () => {
  const list = (...names) => names.map(name => ({ name, url: 'x' }));
  assert.equal(catalog.findEpisode(list('01', '02', '10'), '10'), 2);
  assert.equal(catalog.findEpisode(list('第1期上', '第1期下', '第2期上'), '第1期下'), 1);
  assert.equal(catalog.findEpisode(list('第1期上', '第1期下', '第2期上'), '2'), 2);
  assert.equal(catalog.findEpisode(list('20261101', '20261108'), '2'), 1);
  assert.equal(catalog.findEpisode(list('第01集', '第03集'), '2'), -1);
  assert.equal(catalog.findEpisode(list('1080P'), ''), 0);
  assert.equal(catalog.findEpisode(list('HD中字'), '1'), 0);
});

test('the playlist has absolute addresses, no key, and respects the height limit', async () => {
  assert.match(absolutize(PLAYLIST, 'https://cdn.example/a/b/i.m3u8'), /URI="https:\/\/cdn\.example\/a\/b\/k\.key"[\s\S]*https:\/\/cdn\.example\/a\/b\/0001\.ts[\s\S]*https:\/\/cdn\.example\/x\/0002\.ts/);
  const variants = [{ height: 1080 }, { height: 720 }, { height: 480 }];
  assert.equal(pickVariant(variants, 720).height, 720);
  assert.equal(pickVariant(variants, 200).height, 480);
  assert.equal(pickVariant(variants, null).height, 1080);
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9,RESOLUTION=1920x1080\nhi/i.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=5,RESOLUTION=1280x720\nlo/i.m3u8';
  const result = await loadPlaylist('https://cdn.example/i.m3u8', 720, async url => ({ body: url.endsWith('.example/i.m3u8') ? master : PLAYLIST, url }));
  assert.equal(result.height, 720);
  assert.match(result.content, /cdn\.example\/lo\/0001\.ts/);
  const { fetchText } = upstream({ ffzy: [film(1, '流浪地球')] });
  const response = await call(`/playlist${q({ id: 'ffzy:1' })}`, { fetchText });
  assert.match(response.headers.get('content-type'), /mpegurl/);
  assert.ok(!response.body.includes(KEY));
});

test('browse maps Douban results to playable requests', async () => {
  const fetchText = async url => {
    assert.match(url, /^https:\/\/m\.douban\.com\/rexxar\/api\/v2\/movie\/recommend/);
    return { body: JSON.stringify({ total: 50, items: [{ type: 'movie', id: '1292063', title: '美丽人生', card_subtitle: '1997 / 意大利 / 剧情', rating: { value: 9.5, count: 1400000 }, pic: { normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2578474613.jpg' } }] }), url };
  };
  const { body } = await call(`/browse${q({ genre: '喜剧', sort: 'score' })}`, { fetchText });
  assert.deepEqual({ ...body.results[0], play_path: undefined }, {
    douban_id: '1292063',
    title: '美丽人生',
    year: '1997',
    kind: '电影',
    region: '意大利',
    rating: 9.5,
    rating_count: 1400000,
    genres: ['剧情'],
    directors: [],
    actors: [],
    intro: null,
    poster_path: '/api/v1/poster?douban_id=1292063',
    play_path: undefined
  });
  assert.equal(body.has_more, true);
});

test('the guide and the OpenAPI file cover every endpoint', async () => {
  const guide = (await call('/guide')).body;
  const spec = (await call('/openapi.json')).body;
  for (const path of ['/play', '/search', '/detail', '/browse']) assert.ok(guide.includes(`/api/v1${path}`), path);
  assert.equal(Object.keys(spec.paths).length, Object.keys(ROUTES).length);
  assert.ok(Object.values(spec.paths).every(methods => Object.keys(methods).join() === 'get'));
});

test('sources and content filters stay in step with the website', async () => {
  const sandbox = { window: {}, URL, console };
  vm.runInNewContext(await read('js/config.js'), sandbox);
  assert.deepEqual(catalog.DEFAULT_SOURCES, [...sandbox.window.DEFAULT_SELECTED_APIS]);
  const app = await read('js/app.js');
  const words = name => vm.runInNewContext(`${new RegExp(`${name} = (\\[[^\\]]*\\])`).exec(app)[1]}.join()`);
  assert.equal(catalog.BLOCKED_CATEGORIES.join(), words('YELLOW_CATEGORY_KEYWORDS'));
  assert.equal(catalog.BLOCKED_TITLES.join(), words('YELLOW_TITLE_KEYWORDS'));
  assert.equal(globalThis.window, undefined);
});

const listen = async server => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
};

test('the standalone server uses the sources it can reach, one of each family first', async t => {
  const rows = Object.fromEntries(['huya', 'guangsu', 'zy360', 'wujin'].map(code => [code, [row(1, '庆余年')]]));
  const { fetchText, calls } = upstream(rows);
  t.after(() => catalog.useSources(catalog.DEFAULT_SOURCES, catalog.FALLBACK_SOURCES));
  const found = await refreshSources(fetchText);
  assert.deepEqual([...found].sort(), ['guangsu', 'huya', 'wujin', 'zy360']);
  assert.equal(new Set(found.slice(0, 3).map(code => SITES[code].family || code)).size, 3);
  // 断网时不清空名单
  catalog.clearCache();
  assert.deepEqual(await refreshSources(upstream('down').fetchText), []);

  catalog.clearCache();
  calls.length = 0;
  const server = createServer({ apiKey: KEY, fetcher: fetchText });
  const base = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const headers = { authorization: `Bearer ${KEY}` };
  const response = await fetch(`${base}/api/v1/play${q({ title: '庆余年' })}`, { headers });
  assert.equal((await response.json()).stream.verified, true);
  assert.equal(calls.filter(url => url.includes('wd=')).length, 3, '主列表每家只查最快的一个镜像，同源镜像留在备用');
  assert.equal((await fetch(`${base}/api/v1`)).status, 401);
  assert.equal((await fetch(`${base}/`)).status, 404);
  assert.equal((await fetch(`${base}/js/hls-ad-filter.js`)).status, 200);
});

test('when the first four lines fail the next ones are tried', async t => {
  const codes = ['ysgc', 'ffzy', 'bfzy', 'jszy', 'wujin'];
  const { fetchText } = upstream(Object.fromEntries(codes.map((code, i) => [code, [film(i + 1, '流浪地球')]])), url => {
    if (!url.includes('/f5/')) throw new Error('HTTP 403');
    return PLAYLIST;
  });
  const { body } = await call(`/play${q({ title: '流浪地球' })}`, { fetchText });
  assert.equal(body.id, 'wujin:5');
  assert.equal(body.stream.verified, true);
});

test('addresses returned by sources cannot reach the internal network', async t => {
  for (const address of [
    '127.0.0.1', '10.0.0.1', '100.100.100.200', '169.254.169.254', '240.0.0.1',
    '::', '::1', '::7f00:1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::ffff:a00:1',
    '::ffff:c0a8:101', '::ffff:a9fe:a9fe', '::ffff:0:127.0.0.1', '::ffff:0:0:1',
    '64:ff9b::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b:1::1',
    'fc00::1', 'fe80::1%en0', 'fec0::1', 'ff02::1', '2002:7f00:0001::1'
  ]) assert.ok(isPrivateAddress(address), address);
  assert.ok(!isPrivateAddress('1.1.1.1'));
  assert.ok(!isPrivateAddress('2606:4700:4700::1111'));
  const server = http.createServer((req, res) => res.end('secret'));
  const base = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  for (const url of [
    base, base.replace('127.0.0.1', 'localhost'),
    'http://[::ffff:7f00:1]/', 'http://[64:ff9b::7f00:1]/',
    'http://100.100.100.200/latest/meta-data/', 'file:///etc/passwd'
  ]) {
    await assert.rejects(nodeFetch(url, { timeout: 2000 }), url);
  }

  // Malformed redirect Location rejects cleanly instead of crashing Node.
  const origGet = http.get;
  http.get = (_url, _opts, cb) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    const res = new EventEmitter();
    res.statusCode = 302;
    res.headers = { location: 'http://[::1' };
    res.resume = () => {};
    queueMicrotask(() => cb(res));
    return req;
  };
  t.after(() => { http.get = origGet; });
  await assert.rejects(nodeFetch('http://93.184.216.34/redir', { timeout: 2000 }), /无效的重定向地址/);
});

test('switch_line_path works even when the broken source is down and validates exclude', async () => {
  let ysgcDown = false;
  const rows = {
    ysgc: [film(1, '流浪地球', { vod_year: '2019', vod_play_url: 'HD$https://cdn.example/ysgc/1.m3u8' })],
    ffzy: [film(2, '流浪地球', { vod_year: '2019', vod_play_url: '正片$https://cdn.example/ffzy/2.m3u8' })]
  };
  const fetchText = async url => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (!source) return { body: PLAYLIST, url };
    if (source === 'ysgc' && ysgcDown) throw new Error('ECONNREFUSED');
    const query = new URL(url).searchParams;
    const list = (rows[source] || []).filter(item => query.has('ids') ? String(item.vod_id) === query.get('ids') : item.vod_name.includes(query.get('wd')));
    return { body: JSON.stringify({ list }), url };
  };

  const first = await call(`/play${q({ title: '流浪地球', year: '2019' })}`, { fetchText });
  assert.equal(first.status, 200);
  assert.equal(first.body.id, 'ysgc:1');
  assert.match(first.body.switch_line_path, /title=/);
  assert.match(first.body.switch_line_path, /exclude=ysgc%3A1/);

  // Original source dies completely; switch_line_path still switches seamlessly to ffzy:2 despite differing label (HD vs 正片).
  ysgcDown = true;
  catalog.clearCache();
  const switched = await call(first.body.switch_line_path.replace('/api/v1', ''), { fetchText });
  assert.equal(switched.status, 200);
  assert.equal(switched.body.id, 'ffzy:2');

  // Invalid exclude ID is rejected with 400.
  const badExclude = await call(`/play${q({ title: '流浪地球', exclude: 'bad:id,../../x' })}`, { fetchText });
  assert.equal(badExclude.status, 400);
  assert.equal(badExclude.body.error.code, 'invalid_parameter');
});

test('probeSourceTiers sorts by latency and splits mirrors into primary and backup tiers', async () => {
  const delays = { guangsu: 5, huya: 35, wujin: 20 };
  const fetchText = async url => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (!delays[source]) throw new Error('down');
    await new Promise(resolve => setTimeout(resolve, delays[source]));
    return { body: JSON.stringify({ list: [row(1, '庆余年')] }), url };
  };
  const tiers = await catalog.probeSourceTiers(fetchText);
  assert.deepEqual(tiers.first, ['guangsu', 'wujin']);
  assert.deepEqual(tiers.then, ['huya']);
});

test('firstPlayable aborts losing playlist probes and node-fetch omits unrequested Referer', async t => {
  const abortedUrls = [];
  const fetchText = async (url, { signal } = {}) => {
    const source = Object.keys(SITES).find(code => url.startsWith(`${SITES[code].api}?`));
    if (source) {
      const id = source === 'ysgc' ? 1 : 2;
      return { body: JSON.stringify({ list: [film(id, '快慢测试')] }), url };
    }
    if (url.includes('/f1/')) return { body: PLAYLIST, url };
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        abortedUrls.push(url);
        reject(new Error('aborted'));
      }, { once: true });
    });
  };
  const res = await call(`/play${q({ title: '快慢测试' })}`, { fetchText });
  assert.equal(res.status, 200);
  assert.equal(res.body.id, 'ysgc:1');
  assert.ok(abortedUrls.some(u => u.includes('/f2/')), 'losing playlist probe must be aborted');

  // Verify node-fetch sends Referer ONLY when explicitly passed and rejects unsupported Content-Encoding
  const seenHeaders = [];
  const origGet = http.get;
  http.get = (_url, opts, cb) => {
    seenHeaders.push(opts.headers);
    const req = new EventEmitter();
    req.destroy = () => {};
    const resStream = new EventEmitter();
    resStream.statusCode = 200;
    resStream.headers = opts.headers.Accept === 'application/zstd-test' ? { 'content-encoding': 'zstd' } : {};
    resStream.resume = () => {};
    queueMicrotask(() => {
      cb(resStream);
      resStream.emit('data', Buffer.from('ok'));
      resStream.emit('end');
    });
    return req;
  };
  t.after(() => { http.get = origGet; });

  await nodeFetch('http://93.184.216.34/no-ref', { timeout: 2000 });
  assert.equal(seenHeaders.at(-1).Referer, undefined);
  await nodeFetch('http://93.184.216.34/with-ref', { timeout: 2000, referer: 'https://movie.douban.com/' });
  assert.equal(seenHeaders.at(-1).Referer, 'https://movie.douban.com/');
  await assert.rejects(nodeFetch('http://93.184.216.34/zstd', { timeout: 2000, accept: 'application/zstd-test' }), /不支持的内容编码/);
});

test('Cloudflare /api/v1 fetcher omits unrequested Referer and cancels chunked responses over 12 MiB', async () => {
  const { onRequest: v1OnRequest } = await import('../functions/api/v1/[[path]].js');
  const origFetch = globalThis.fetch;
  let seenReferer;
  let readerCancelled = false;
  try {
    globalThis.fetch = async (_url, opts) => {
      seenReferer = opts.headers.Referer;
      const chunk = new Uint8Array(1024 * 1024);
      let sent = 0;
      const stream = new ReadableStream({
        pull(controller) {
          if (sent >= 20) { controller.close(); return; }
          sent++;
          controller.enqueue(chunk);
        },
        cancel() { readerCancelled = true; }
      });
      return new Response(stream, { status: 200 });
    };
    const r = await v1OnRequest({
      request: new Request('https://tv.example/api/v1/detail?id=ysgc:1', { headers: { authorization: `Bearer ${KEY}` } }),
      env: { API_KEY: KEY }
    });
    assert.equal(r.status, 502);
    assert.equal(seenReferer, undefined, 'CF /api/v1 must not force Referer when caller omits it');
    assert.equal(readerCancelled, true, 'CF /api/v1 must cancel chunked stream exceeding 12 MiB');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('standalone.mjs CLI boot passes fetchText to probeSourceTiers and logs tiered sources', async t => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const baseDir = await mkdtemp(path.join(os.tmpdir(), 'libretv-standalone-cli-'));
  const tmpDir = path.join(baseDir, 'release');
  const linkDir = path.join(baseDir, 'app');
  t.after(() => rm(baseDir, { recursive: true, force: true }));

  await cp(path.join(repoRoot, 'package.json'), path.join(tmpDir, 'package.json'));
  await cp(path.join(repoRoot, 'server-api'), path.join(tmpDir, 'server-api'), { recursive: true });
  await cp(path.join(repoRoot, 'js'), path.join(tmpDir, 'js'), { recursive: true });

  await writeFile(path.join(tmpDir, 'server-api', 'node-fetch.mjs'), `
import { SITES } from './shared.mjs';
const DELAYS = { guangsu: 5, huya: 30, wujin: 15 };
export function isPrivateAddress() { return false; }
export async function fetchBinary() { throw new Error('unused'); }
export async function fetchText(url) {
  const source = Object.keys(SITES).find(code => url.startsWith(SITES[code].api + '?'));
  if (!DELAYS[source]) throw new Error('down');
  await new Promise(resolve => setTimeout(resolve, DELAYS[source]));
  return {
    body: JSON.stringify({ list: [{ vod_id: 1, vod_name: '庆余年', vod_year: '2024', type_name: '国产剧', vod_play_from: 'm3u8', vod_play_url: '第01集$https://cdn.example/1.m3u8' }] }),
    url
  };
}
`);

  await symlink(tmpDir, linkDir);
  const child = spawn(process.execPath, [path.join(linkDir, 'server-api', 'standalone.mjs')], {
    env: { ...process.env, API_KEY: KEY, HOST: '127.0.0.1', PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });

  let listenLoggedAt = -1;
  let probeLoggedAt = -1;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`standalone boot timeout\nstdout=${stdout}\nstderr=${stderr}`)), 10000);
    const check = () => {
      if (listenLoggedAt < 0 && stdout.includes('点播 API 运行在')) {
        listenLoggedAt = stdout.indexOf('点播 API 运行在');
      }
      if (probeLoggedAt < 0 && stdout.includes('能用的资源站（主 2 / 备用 1）')) {
        probeLoggedAt = stdout.indexOf('能用的资源站（主 2 / 备用 1）');
      }
      if (listenLoggedAt >= 0 && probeLoggedAt >= 0) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', check);
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`standalone exited early (${code})\nstdout=${stdout}\nstderr=${stderr}`));
    });
  });

  assert.ok(listenLoggedAt >= 0 && probeLoggedAt > listenLoggedAt, 'standalone should listen before async probe completes');
  assert.match(stdout, /能用的资源站（主 2 \/ 备用 1）/);
  assert.doesNotMatch(stdout + stderr, /所有资源站都连不上|fetchText is not a function/);

  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.kill('SIGTERM');
  const exit = await exited;
  assert.equal(exit.code, 0);
});
