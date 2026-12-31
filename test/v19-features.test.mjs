import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { handleApi } from '../server-api/api.mjs';
import { SESSION_COOKIE_NAME, createSessionToken, resolvePasswordHash } from '../server-api/auth.mjs';
import { searchTitles } from '../server-api/catalog.mjs';
import { parseMasterVariants, pickHighestBandwidthVariant } from '../server-api/hls-rewrite.mjs';
import { shouldBypassProxy } from '../server-api/node-fetch.mjs';
import { pickVariant } from '../server-api/stream.mjs';
import { onRequest as cfAuthOnRequest } from '../functions/api/auth/[[action]].js';
import { onRequest as cfProxyOnRequest } from '../functions/proxy/[[path]].js';
import { loginCookie, rawHttpRequest, readProjectFile, rootDir, waitForServer } from './helpers/server.mjs';

// ---------------------------------------------------------------------------
// 1. server-api/api.mjs /api/v1/browse: has_more, region without year, play_path clamping
// ---------------------------------------------------------------------------
test('v1.9.0 /api/v1/browse sets has_more=false on empty page, parses yearless region, and clamps play_path', async () => {
  const apiKey = 'v19-browse-test-api-key-012345';
  const authHeaders = { Authorization: `Bearer ${apiKey}` };

  // Empty page (received === 0) must report has_more: false even if upstream claims total > start
  const emptyRes = await handleApi(new Request('https://tv.example/api/v1/browse?kind=%E7%94%B5%E5%BD%B1&page=2&limit=10', {
    headers: authHeaders
  }), {
    apiKey,
    fetchText: async () => ({ body: JSON.stringify({ total: 100, items: [] }), url: 'https://m.douban.com/' })
  });
  assert.equal(emptyRes.status, 200);
  const emptyData = await emptyRes.json();
  assert.equal(emptyData.has_more, false);
  assert.deepEqual(emptyData.results, []);

  // Region without year, valid title/year, >60-char title -> play_path: null, out-of-range year omitted
  const longTitle = '超长片名'.repeat(16); // 64 chars (> 60)
  const itemsRes = await handleApi(new Request('https://tv.example/api/v1/browse?kind=%E7%94%B5%E5%BD%B1&page=1&limit=10', {
    headers: authHeaders
  }), {
    apiKey,
    fetchText: async () => ({
      body: JSON.stringify({
        total: 50,
        items: [
          { id: '1', type: 'movie', title: '无年份影片', card_subtitle: '未知 / 中国大陆 / 剧情', rating: { value: 8.2 } },
          { id: '2', type: 'movie', title: longTitle, card_subtitle: '2025 / 美国 / 动作', rating: { value: 7.5 } },
          { id: '3', type: 'movie', title: '异常年份片', card_subtitle: '1850 / 法国 / 喜剧', rating: { value: 6.9 } },
          { id: '4', type: 'movie', title: '正常影片', card_subtitle: '2025 / 日本 / 动画', rating: { value: 8.8 } }
        ]
      }),
      url: 'https://m.douban.com/'
    })
  });
  assert.equal(itemsRes.status, 200);
  const data = await itemsRes.json();
  assert.equal(data.has_more, true);

  assert.equal(data.results[0].year, null);
  assert.equal(data.results[0].region, '中国大陆');
  assert.equal(data.results[0].play_path, '/api/v1/play?title=%E6%97%A0%E5%B9%B4%E4%BB%BD%E5%BD%B1%E7%89%87');

  assert.equal(data.results[1].title, longTitle);
  assert.equal(data.results[1].play_path, null);

  assert.equal(data.results[2].year, '1850');
  assert.equal(data.results[2].region, '法国');
  assert.equal(data.results[2].play_path, '/api/v1/play?title=%E5%BC%82%E5%B8%B8%E5%B9%B4%E4%BB%BD%E7%89%87');

  assert.equal(data.results[3].year, '2025');
  assert.equal(data.results[3].region, '日本');
  assert.equal(data.results[3].play_path, '/api/v1/play?title=%E6%AD%A3%E5%B8%B8%E5%BD%B1%E7%89%87&year=2025');
});

// ---------------------------------------------------------------------------
// 2. server-api/catalog.mjs: pure-punctuation query returns [] with 0 upstream calls
// ---------------------------------------------------------------------------
test('v1.9.0 catalog.searchTitles rejects pure-punctuation queries immediately with 0 fetches', async () => {
  let fetches = 0;
  const fetchText = async () => {
    fetches++;
    return { body: '{"list":[]}', url: 'https://a.example/' };
  };
  for (const query of ['   ', '!!!', '《》【】·—…?!', '""\'\'']) {
    const res = await searchTitles(query, fetchText);
    assert.deepEqual(res, [], `expected [] for punctuation query ${JSON.stringify(query)}`);
  }
  assert.equal(fetches, 0);
});

// ---------------------------------------------------------------------------
// 3. server-api/node-fetch.mjs: NO_PROXY IPv6 [...] brackets & :port parsing
// ---------------------------------------------------------------------------
test('v1.9.0 shouldBypassProxy parses IPv6 brackets, :port suffixes, and exact IP literals', () => {
  assert.equal(shouldBypassProxy('2001:db8::1', '[2001:db8::1]'), true);
  assert.equal(shouldBypassProxy('[2001:db8::1]', '[2001:db8::1]:443'), true);
  assert.equal(shouldBypassProxy('::1', '[::1]:8080,example.com:8443'), true);
  assert.equal(shouldBypassProxy('2001:db8::2', '[2001:db8::1]:443'), false);
  // Malformed bracket entry is ignored safely
  assert.equal(shouldBypassProxy('2001:db8::1', '[2001:db8::1,other.test'), false);
  assert.equal(shouldBypassProxy('2001:db8::1', '[2001:db8::1]:notaport'), false);
  // Hostname with :port and subdomain matching
  assert.equal(shouldBypassProxy('api.example.com', 'example.com:8080'), true);
  assert.equal(shouldBypassProxy('example.com', '.example.com:443'), true);
  assert.equal(shouldBypassProxy('notexample.com', 'example.com:443'), false);
  // IPv4 literal uses exact match (no suffix false positive)
  assert.equal(shouldBypassProxy('10.0.0.1', '10.0.0.1:8080'), true);
  assert.equal(shouldBypassProxy('110.0.0.1', '10.0.0.1'), false);
});

// ---------------------------------------------------------------------------
// 4. server.mjs + CF /api/auth/logout CSRF + server.mjs ?probe=1 truncation & Content-Length
// ---------------------------------------------------------------------------
test('v1.9.0 Node server.mjs and CF auth enforce logout CSRF, and Node proxy truncates ?probe=1 at 2 MiB & preserves Content-Length', async t => {
  // 4a) Cloudflare Pages /api/auth/logout CSRF matrix
  const cfEnv = { PASSWORD: 'v19-cf-logout-password' };
  const cfLogout = headers => cfAuthOnRequest({
    request: new Request('https://tv.example/api/auth/logout', { method: 'POST', headers }),
    env: cfEnv,
    params: { action: ['logout'] }
  });

  for (const badHeaders of [
    { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.example' },
    { 'Sec-Fetch-Site': 'same-site', Origin: 'https://sub.tv.example' },
    { Origin: 'null' },
    { Origin: 'https://evil.example' }
  ]) {
    const blocked = await cfLogout(badHeaders);
    assert.equal(blocked.status, 403, `CF logout must reject ${JSON.stringify(badHeaders)}`);
    assert.equal(blocked.headers.get('set-cookie'), null, '403 logout must not clear cookie');
  }

  for (const okHeaders of [
    { 'Sec-Fetch-Site': 'same-origin', Origin: 'https://tv.example' },
    {} // direct non-browser POST (e.g. curl)
  ]) {
    const allowed = await cfLogout(okHeaders);
    assert.equal(allowed.status, 200, `CF logout must allow ${JSON.stringify(okHeaders)}`);
    assert.match(allowed.headers.get('set-cookie') || '', /libretv_session=;.*Max-Age=0/);
  }

  // 4b) Node server.mjs logout CSRF + ?probe=1 clean 2 MiB truncation + uncompressed 200/HEAD Content-Length
  const THREE_MIB = 3 * 1024 * 1024;
  const EXACT_TWO_MIB = 2 * 1024 * 1024;
  const upstreamProxy = http.createServer((req, res) => {
    const target = new URL(req.url);
    if (target.pathname === '/probe-3mb') {
      // Upstream ignores Range header and declares Content-Length: 3 MiB
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(THREE_MIB)
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const chunk = Buffer.alloc(64 * 1024, 0x5a);
      let remaining = THREE_MIB;
      const pump = () => {
        while (remaining > 0) {
          const piece = remaining >= chunk.length ? chunk : chunk.subarray(0, remaining);
          remaining -= piece.length;
          if (!res.write(piece)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      pump();
      return;
    }
    if (target.pathname === '/plain-video') {
      const payload = Buffer.from('0123456789abcdef');
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': String(payload.length)
      });
      res.end(req.method === 'HEAD' ? undefined : payload);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => upstreamProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => upstreamProxy.close());
  const proxyPort = upstreamProxy.address().port;

  const pass = 'v19-node-server-pass';
  const child = spawn(process.execPath, [path.join(rootDir, 'server.mjs')], {
    cwd: rootDir,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      PASSWORD: pass,
      MAX_RETRIES: '0',
      HTTP_PROXY: `http://127.0.0.1:${proxyPort}`
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const { port } = await waitForServer(child);
  const cookie = await loginCookie(port, pass);

  // Node logout CSRF checks
  for (const badHeaders of [
    { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.example', Cookie: cookie },
    { 'Sec-Fetch-Site': 'same-site', Origin: `http://sub.127.0.0.1:${port}`, Cookie: cookie },
    { Origin: 'null', Cookie: cookie },
    { Origin: 'https://evil.example', Cookie: cookie }
  ]) {
    const blocked = await rawHttpRequest({ port, method: 'POST', path: '/api/auth/logout', headers: badHeaders });
    assert.equal(blocked.status, 403, `Node logout must reject ${JSON.stringify(badHeaders)}`);
    assert.equal(blocked.headers['set-cookie'], undefined);
  }

  const sameOriginLogout = await rawHttpRequest({
    port,
    method: 'POST',
    path: '/api/auth/logout',
    headers: { 'Sec-Fetch-Site': 'same-origin', Origin: `http://127.0.0.1:${port}`, Cookie: cookie }
  });
  assert.equal(sameOriginLogout.status, 200);
  assert.match(String(sameOriginLogout.headers['set-cookie'] || ''), /libretv_session=;.*Max-Age=0/);

  const directLogout = await rawHttpRequest({
    port,
    method: 'POST',
    path: '/api/auth/logout',
    headers: { Cookie: cookie }
  });
  assert.equal(directLogout.status, 200);
  assert.match(String(directLogout.headers['set-cookie'] || ''), /libretv_session=;.*Max-Age=0/);

  // ?probe=1 with declared Content-Length: 3 MiB returns clean 200 truncated at exact 2 MiB
  const probeRes = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://probe-upstream.example/probe-3mb')}?probe=1`,
    headers: { Cookie: cookie, Range: 'bytes=0-2097151' }
  });
  assert.equal(probeRes.status, 200);
  assert.equal(probeRes.buffer.length, EXACT_TWO_MIB);

  // Uncompressed 200 and HEAD preserve Content-Length
  const plainGet = await rawHttpRequest({
    port,
    path: `/proxy/${encodeURIComponent('http://probe-upstream.example/plain-video')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(plainGet.status, 200);
  assert.equal(plainGet.headers['content-length'], '16');
  assert.equal(plainGet.body, '0123456789abcdef');

  const plainHead = await rawHttpRequest({
    port,
    method: 'HEAD',
    path: `/proxy/${encodeURIComponent('http://probe-upstream.example/plain-video')}`,
    headers: { Cookie: cookie }
  });
  assert.equal(plainHead.status, 200);
  assert.equal(plainHead.headers['content-length'], '16');
  assert.equal(plainHead.buffer.length, 0);
});

// ---------------------------------------------------------------------------
// 5. server-api/stream.mjs: pickVariant prefers explicit RESOLUTION over resolution-less variants
// ---------------------------------------------------------------------------
test('v1.9.0 stream.pickVariant prefers explicit resolution variants and respects maxHeight', () => {
  const variants = [
    { url: 'https://cdn.example/audio-or-unknown.m3u8', height: null, bandwidth: 9_000_000 },
    { url: 'https://cdn.example/720.m3u8', height: 720, bandwidth: 1_500_000 },
    { url: 'https://cdn.example/1080.m3u8', height: 1080, bandwidth: 3_000_000 }
  ];
  assert.equal(pickVariant(variants)?.url, 'https://cdn.example/1080.m3u8');
  assert.equal(pickVariant(variants, 720)?.url, 'https://cdn.example/720.m3u8');
  assert.equal(pickVariant(variants, 480)?.url, 'https://cdn.example/720.m3u8');
  // Fallback when no variant declares RESOLUTION
  const noRes = [
    { url: 'https://cdn.example/low.m3u8', height: null, bandwidth: 500_000 },
    { url: 'https://cdn.example/high.m3u8', height: null, bandwidth: 2_500_000 }
  ];
  assert.equal(pickVariant(noRes, 720)?.url, 'https://cdn.example/high.m3u8');
});

// ---------------------------------------------------------------------------
// 6. functions/proxy/[[path]].js: ABR master rewrite parity, [:,]BANDWIDTH= precision & non-M3U8 rejection (502, no KV poison)
// ---------------------------------------------------------------------------
test('v1.9.0 CF proxy preserves ABR master variants, matches [:,]BANDWIDTH= precisely, and rejects non-M3U8 payloads without KV poisoning', async () => {
  const password = 'v19-cf-proxy-password';
  const canonicalHash = await resolvePasswordHash({ password });
  const token = await createSessionToken(canonicalHash);
  const cookieHeader = `${SESSION_COOKIE_NAME}=${token}`;
  const origFetch = globalThis.fetch;

  try {
    // 6a) Master playlist preserves all ABR variants rewritten to /proxy/ (matching Node server.mjs),
    //     and shared parseMasterVariants/pickHighestBandwidthVariant still ignores AVERAGE-BANDWIDTH
    const masterPlaylist = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=9000000,BANDWIDTH=500000',
      'low.m3u8',
      '#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=1000000,BANDWIDTH=2000000',
      'high.m3u8'
    ].join('\n');
    const parsedVariants = parseMasterVariants(masterPlaylist, 'https://cdn.example/master.m3u8');
    assert.equal(pickHighestBandwidthVariant(parsedVariants)?.url, 'https://cdn.example/high.m3u8');

    const fetchedUrls = [];
    globalThis.fetch = async url => {
      const target = String(url);
      fetchedUrls.push(target);
      if (target.endsWith('/master.m3u8')) {
        return new Response(masterPlaylist, { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
      }
      if (target.endsWith('/high.m3u8')) {
        return new Response('#EXTM3U\n#EXTINF:5,\nseg-high.ts\n', { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
      }
      return new Response('#EXTM3U\n#EXTINF:5,\nseg-low.ts\n', { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
    };
    const okRes = await cfProxyOnRequest({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/master.m3u8')}`, {
        headers: { Cookie: cookieHeader }
      }),
      env: { PASSWORD: password }
    });
    assert.equal(okRes.status, 200);
    const body = await okRes.text();
    assert.ok(body.includes('/proxy/https%3A%2F%2Fcdn.example%2Flow.m3u8'));
    assert.ok(body.includes('/proxy/https%3A%2F%2Fcdn.example%2Fhigh.m3u8'));
    assert.deepEqual(fetchedUrls, ['https://cdn.example/master.m3u8']);

    const variantRes = await cfProxyOnRequest({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/high.m3u8')}`, {
        headers: { Cookie: cookieHeader }
      }),
      env: { PASSWORD: password }
    });
    assert.equal(variantRes.status, 200);
    assert.match(await variantRes.text(), /seg-high\.ts/);

    // 6b) Upstream declaring M3U8 Content-Type but returning HTML returns 502 and does NOT write to KV
    const kvWrites = [];
    const mockKv = { get: async () => null, put: async (k, v) => kvWrites.push({ k, v }) };
    const pending = [];
    globalThis.fetch = async () => new Response('<html><body>Blocked</body></html>', {
      status: 200,
      headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
    });
    const htmlAsM3u8 = await cfProxyOnRequest({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/fake.m3u8')}`, {
        headers: { Cookie: cookieHeader }
      }),
      env: { PASSWORD: password, LIBRETV_PROXY_KV: mockKv },
      waitUntil: p => pending.push(p)
    });
    await Promise.all(pending);
    assert.equal(htmlAsM3u8.status, 502);
    assert.equal(kvWrites.length, 0, 'non-M3U8 error page must never poison KV');

    // 6c) Master playlist rewrites variant URL; fetching a fake-M3U8 HTML variant returns 502 without KV poisoning
    globalThis.fetch = async url => {
      if (String(url).endsWith('/m2.m3u8')) {
        return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nsub.m3u8\n', {
          status: 200,
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
        });
      }
      return new Response('<html>403</html>', { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
    };
    const master2 = await cfProxyOnRequest({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/m2.m3u8')}`, {
        headers: { Cookie: cookieHeader }
      }),
      env: { PASSWORD: password, LIBRETV_PROXY_KV: mockKv },
      waitUntil: p => pending.push(p)
    });
    assert.equal(master2.status, 200);
    assert.ok((await master2.text()).includes('/proxy/https%3A%2F%2Fcdn.example%2Fsub.m3u8'));
    kvWrites.length = 0;

    const badSub = await cfProxyOnRequest({
      request: new Request(`https://tv.example/proxy/${encodeURIComponent('https://cdn.example/sub.m3u8')}`, {
        headers: { Cookie: cookieHeader }
      }),
      env: { PASSWORD: password, LIBRETV_PROXY_KV: mockKv },
      waitUntil: p => pending.push(p)
    });
    await Promise.all(pending);
    assert.equal(badSub.status, 502);
    assert.equal(kvWrites.length, 0, 'HTML variant claiming M3U8 must not poison KV');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 7. js/source-availability.js: source-signature cacheKey + debounced flush + in-loop isWanted
// ---------------------------------------------------------------------------
test('v1.9.0 SourceAvailability keys cache by source signature, debounces writes until flush, and honors in-loop isWanted', async () => {
  const values = new Map([['selectedAPIs', JSON.stringify(['b', 'a'])]]);
  const storage = {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value))
  };
  const calls = [];
  const listeners = new Map();
  let wanted = true;
  const sandbox = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    localStorage: storage,
    window: {
      localStorage: storage,
      addEventListener: (ev, fn) => listeners.set(ev, fn)
    },
    document: { addEventListener() {} }
  };
  vm.createContext(sandbox);
  vm.runInContext(await readProjectFile('js/config.js'), sandbox);
  sandbox.window.DEFAULT_SELECTED_APIS = ['a', 'b'];
  sandbox.window.API_SITES = {
    a: { api: 'https://a.example' },
    b: { api: 'https://b.example' },
    c: { api: 'https://c.example' }
  };
  sandbox.window.getApiSearchContext = id => ({ apiBaseUrl: `https://${id}.example` });
  sandbox.window.fetchVodApiJson = async url => {
    const id = new URL(url).hostname.split('.')[0];
    calls.push(id);
    if (id === 'b') {
      return { list: [] };
    }
    if (id === 'a') {
      return { list: [{ vod_name: '测试影片', vod_year: '2026', type_name: '剧情片', vod_play_url: '正片$https://cdn.example/1.m3u8' }] };
    }
    return { list: [] };
  };
  vm.runInContext(await readProjectFile('js/source-availability.js'), sandbox);
  const api = sandbox.window.SourceAvailability;

  // Sorted source signature in cacheKey
  assert.equal(api.cacheKey({ title: '测试影片', year: '2026', kind: 'movie' }), '测试影片|2026|movie|a,b');
  values.set('selectedAPIs', JSON.stringify(['a', 'b']));
  assert.equal(api.cacheKey({ title: '测试影片', year: '2026', kind: 'movie' }), '测试影片|2026|movie|a,b');
  values.set('selectedAPIs', JSON.stringify(['a', 'c']));
  assert.equal(api.cacheKey({ title: '测试影片', year: '2026', kind: 'movie' }), '测试影片|2026|movie|a,c');

  // Debounced write: not yet in localStorage immediately after check(), persisted after flush()
  values.set('selectedAPIs', JSON.stringify(['b', 'a']));
  assert.equal(await api.check({ title: '测试影片', year: '2026', kind: 'movie' }), true);
  assert.equal(values.has('sourceAvailabilityV1'), false, 'write should be debounced');
  api.flush();
  assert.equal(values.has('sourceAvailabilityV1'), true, 'flush writes cache to localStorage');

  // In-loop isWanted(): abort searching second source after first source resolves
  calls.length = 0;
  wanted = true;
  sandbox.window.fetchVodApiJson = async url => {
    const id = new URL(url).hostname.split('.')[0];
    calls.push(id);
    wanted = false; // card disappeared while querying first source
    return { list: [] };
  };
  const abortedResult = await api.check({
    title: '另一部片',
    year: '2026',
    kind: 'movie',
    isWanted: () => wanted
  });
  assert.equal(abortedResult, null);
  assert.deepEqual(calls, ['b'], 'must stop before querying second source once isWanted() turns false');
});

// ---------------------------------------------------------------------------
// 8. js/password.js: lazy-loading libs/sha256.min.js only when !crypto?.subtle
// ---------------------------------------------------------------------------
test('v1.9.0 password.js lazy-loads /libs/sha256.min.js only when crypto.subtle is unavailable', async () => {
  const passwordSrc = await readProjectFile('js/password.js');

  // 8a) Without crypto.subtle: appends /libs/sha256.min.js once even under concurrent calls, restores async window.sha256
  const appended = [];
  const httpSandbox = {
    console,
    setTimeout,
    clearTimeout,
    TextEncoder,
    Uint8Array,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: {
      addEventListener() {},
      dispatchEvent() {},
      getElementById: () => null,
      createElement: tag => ({ tag, src: '', async: false, onload: null, onerror: null, remove() {} }),
      head: {
        appendChild(script) {
          appended.push(script);
          queueMicrotask(() => {
            // Simulate js-sha256 setting global sync window.sha256
            httpSandbox.window.sha256 = input => `fallback:${input}`;
            script.onload?.();
          });
        }
      }
    }
  };
  httpSandbox.window = httpSandbox;
  vm.createContext(httpSandbox);
  vm.runInContext(passwordSrc, httpSandbox);

  const [h1, h2] = await Promise.all([httpSandbox.sha256('alpha'), httpSandbox.sha256('beta')]);
  assert.equal(h1, 'fallback:alpha');
  assert.equal(h2, 'fallback:beta');
  assert.equal(appended.length, 1, 'concurrent callers must deduplicate script injection');
  assert.equal(appended[0].src, '/libs/sha256.min.js');
  assert.equal(typeof httpSandbox.window._jsSha256, 'function');
  assert.notEqual(httpSandbox.window.sha256, httpSandbox.window._jsSha256, 'async wrapper must be restored');
  assert.equal(await httpSandbox.window.sha256('gamma'), 'fallback:gamma');
  assert.equal(appended.length, 1, 'subsequent calls reuse cached _jsSha256');

  // 8b) With crypto.subtle: never injects script
  const httpsAppended = [];
  const httpsSandbox = {
    console,
    setTimeout,
    clearTimeout,
    TextEncoder,
    Uint8Array,
    crypto: globalThis.crypto,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: {
      addEventListener() {},
      dispatchEvent() {},
      getElementById: () => null,
      createElement: () => ({}),
      head: { appendChild: el => httpsAppended.push(el) }
    }
  };
  httpsSandbox.window = httpsSandbox;
  vm.createContext(httpsSandbox);
  vm.runInContext(passwordSrc, httpsSandbox);

  const digest = await httpsSandbox.sha256('abc');
  assert.equal(digest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(httpsAppended.length, 0);
});

// ---------------------------------------------------------------------------
// 9. js/player.js: sameOriginUrl rejects blob: URLs & player.html/diagnostics.html defer contracts
// ---------------------------------------------------------------------------
test('v1.9.0 player.js sameOriginUrl rejects blob: URLs and player.html/diagnostics.html defer all external scripts', async () => {
  const playerSrc = await readProjectFile('js/player.js');
  const navSnippet = playerSrc.slice(0, playerSrc.indexOf('// 页面加载'));
  const loc = { origin: 'https://tv.example', href: 'https://tv.example/player.html', search: '' };
  const navSandbox = {
    URL,
    URLSearchParams,
    console,
    DEFAULT_SELECTED_APIS: [],
    Artplayer: {},
    localStorage: { getItem: () => null },
    history: { length: 1, back() {} },
    document: { referrer: '', addEventListener() {} },
    window: { location: loc, history: { length: 1, back() {} }, self: null, top: null, addEventListener() {} },
    location: loc
  };
  navSandbox.window.self = navSandbox.window;
  navSandbox.window.top = navSandbox.window;
  vm.createContext(navSandbox);
  vm.runInContext(navSnippet, navSandbox);

  assert.equal(navSandbox.sameOriginUrl('https://tv.example/s=test'), 'https://tv.example/s=test');
  assert.equal(navSandbox.sameOriginUrl('/index.html?s=1'), 'https://tv.example/index.html?s=1');
  assert.equal(navSandbox.sameOriginUrl('blob:https://tv.example/1234-5678'), '');
  assert.equal(navSandbox.sameOriginUrl('javascript:alert(1)'), '');
  assert.equal(navSandbox.sameOriginUrl('https://evil.example/s=test'), '');

  // player.html: __ENV__ in <head> and all external scripts carry defer
  const playerHtml = await readProjectFile('player.html');
  const playerHead = playerHtml.slice(playerHtml.indexOf('<head>'), playerHtml.indexOf('</head>'));
  assert.match(playerHead, /window\.__ENV__\.PASSWORD\s*=\s*"\{\{PASSWORD\}\}";/);
  const playerScripts = [...playerHtml.matchAll(/<script\s+src="([^"]+)"([^>]*)><\/script>/g)];
  assert.ok(playerScripts.length >= 25);
  for (const [, src, attrs] of playerScripts) {
    assert.match(attrs, /\bdefer\b/, `player.html script ${src} must carry defer`);
  }

  // diagnostics.html: all external scripts carry defer
  const diagHtml = await readProjectFile('diagnostics.html');
  const diagScripts = [...diagHtml.matchAll(/<script\s+src="([^"]+)"([^>]*)><\/script>/g)];
  assert.ok(diagScripts.length >= 10);
  for (const [, src, attrs] of diagScripts) {
    assert.match(attrs, /\bdefer\b/, `diagnostics.html script ${src} must carry defer`);
  }
});
