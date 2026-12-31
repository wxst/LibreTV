// 只有点播 API 的独立服务：不含网页，不依赖 npm 包，适合放在境内服务器上。
// 境内外能连上的资源站不同，而且会变：启动后异步探测一遍，之后每半小时更新。
// 环境变量：API_KEY 必填；HOST 默认 127.0.0.1；PORT 默认 8787。
import http from 'node:http';
import { readFileSync, realpathSync } from 'node:fs';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { probeSourceTiers, useSources } from './catalog.mjs';
import {
  attachConnectRejector,
  createNodeApiV1Handler,
  sendNodeResponse
} from './node-api-adapter.mjs';
import { fetchBinary, fetchText } from './node-fetch.mjs';
import { applyBaselineSecurityHeaders } from './proxy-headers.mjs';
import { SITES } from './shared.mjs';

const adFilter = readFileSync(new URL('../js/hls-ad-filter.js', import.meta.url), 'utf8');
const MAX_CONCURRENT_REQUESTS = 64;

function normalizeIp(raw) {
  let ip = String(raw || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const zoneIndex = ip.indexOf('%');
  if (zoneIndex !== -1) ip = ip.slice(0, zoneIndex);
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice(7);
    if (net.isIPv4(mapped)) return mapped;
  }
  return ip;
}

function parseTrustProxyMode(raw) {
  if (raw === true) return 'always';
  if (raw === false) return 'never';
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value || value === 'auto' || value === 'loopback') return 'loopback';
  if (['1', 'true', 'yes', 'on', '*', 'always'].includes(value)) return 'always';
  if (['0', 'false', 'no', 'off', 'never'].includes(value)) return 'never';
  return 'loopback';
}

function isStandaloneHttpsRequest(req, trustProxyMode) {
  if (req.socket?.encrypted) return true;
  if (trustProxyMode === 'never') return false;
  if (trustProxyMode === 'loopback') {
    const ip = normalizeIp(req.socket?.remoteAddress || '');
    const isLoopback = ip === '::1' || (net.isIPv4(ip) && ip.startsWith('127.'));
    if (!isLoopback) return false;
  }
  const protoHeader = String(req.headers?.['x-forwarded-proto'] || '').trim();
  if (!protoHeader) return false;
  const parts = protoHeader.split(',').map(part => part.trim().toLowerCase()).filter(Boolean);
  return parts[parts.length - 1] === 'https';
}

export function createServer({
  apiKey,
  fetcher = fetchText,
  binaryFetcher = fetchBinary,
  maxConcurrent = MAX_CONCURRENT_REQUESTS,
  corsOrigin = process.env.CORS_ORIGIN ?? '',
  trustProxy = process.env.TRUST_PROXY ?? 'auto'
}) {
  const trustProxyMode = parseTrustProxyMode(trustProxy);
  const handleApiV1 = createNodeApiV1Handler({
    apiKey,
    fetchText: fetcher,
    fetchBinary: binaryFetcher,
    maxConcurrent,
    corsOrigin
  });

  const server = http.createServer(async (req, res) => {
    const isHttps = isStandaloneHttpsRequest(req, trustProxyMode);
    applyBaselineSecurityHeaders(res, { isHttps });

    if (typeof req.url !== 'string' || !req.url.startsWith('/') || req.url.startsWith('//')) {
      applyBaselineSecurityHeaders(res, { isHttps, includeNoStore: true });
      sendNodeResponse(req, res, 400, 'Bad Request', {
        'content-type': 'text/plain; charset=utf-8'
      });
      return;
    }
    let reqUrl;
    try {
      reqUrl = new URL(req.url, 'http://localhost');
    } catch {
      applyBaselineSecurityHeaders(res, { isHttps, includeNoStore: true });
      sendNodeResponse(req, res, 400, 'Bad Request', {
        'content-type': 'text/plain; charset=utf-8'
      });
      return;
    }
    const { pathname } = reqUrl;
    const isApiV1 = pathname === '/api/v1' || pathname.startsWith('/api/v1/');
    const method = String(req.method || '').toUpperCase();

    try {
      if (isApiV1) {
        await handleApiV1(req, res, reqUrl);
        return;
      }
      if (pathname === '/js/hls-ad-filter.js' && (method === 'GET' || method === 'HEAD')) {
        sendNodeResponse(req, res, 200, adFilter, {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-cache'
        });
        return;
      }
      applyBaselineSecurityHeaders(res, { isHttps, includeNoStore: true });
      sendNodeResponse(req, res, 404, null);
    } catch (error) {
      if (!req.destroyed && !res.destroyed && error?.name !== 'AbortError') {
        console.error('请求处理失败:', error?.message || error);
      }
      if (!res.headersSent && !res.destroyed) {
        applyBaselineSecurityHeaders(res, { isHttps, includeNoStore: true });
        res.writeHead(500);
      }
      if (!res.writableEnded && !res.destroyed) res.end();
    }
  });
  attachConnectRejector(server, { allow: 'GET', message: 'API 只读，只接受 GET' });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

export async function refreshSources(fetcher = fetchText, signal, onTiers) {
  const tiers = await probeSourceTiers(fetcher, signal, { bypassCache: true });
  if (signal?.aborted) return [];
  const found = [...tiers.first, ...tiers.then];
  // 一个都连不上多半是服务器自己断网，保留原来的名单
  if (tiers.first.length) useSources(tiers.first, tiers.then);
  if (typeof onTiers === 'function') onTiers(tiers, found);
  return found;
}

let isMain = false;
if (process.argv[1]) {
  try {
    isMain = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    isMain = import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}
if (isMain) {
  const { API_KEY = '', HOST = '127.0.0.1', PORT = '8787' } = process.env;
  if (API_KEY.trim().length < 16) {
    console.error('请设置 API_KEY（至少 16 位）');
    process.exit(1);
  }
  const port = Number(PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('PORT 必须为 1 到 65535 之间的整数（0 为系统分配临时端口）');
    process.exit(1);
  }
  let last = null;
  let refreshTimer = null;
  let activeProbe = null;
  let closing = false;
  const scheduleRefresh = delayMs => {
    if (closing) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, delayMs);
    refreshTimer.unref?.();
  };
  const refresh = async () => {
    if (closing) return;
    let delayMs = 60 * 1000;
    const probeController = new AbortController();
    activeProbe = probeController;
    try {
      let tiers = { first: [], then: [] };
      const found = await refreshSources(fetchText, probeController.signal, result => {
        tiers = result;
      });
      if (closing || probeController.signal.aborted) return;
      const text = found.length
        ? `能用的资源站（主 ${tiers.first.length} / 备用 ${tiers.then.length}）：${found.map(code => SITES[code].name).join('、')}`
        : '所有资源站都连不上，检查服务器网络';
      const key = `${[...tiers.first].sort().join()}|${[...tiers.then].sort().join()}`;
      if (key !== last) console.log(text);
      last = key;
      if (found.length) delayMs = 30 * 60 * 1000;
    } catch (error) {
      if (!closing && !probeController.signal.aborted) {
        console.error('探测资源站失败:', error?.message || error);
      }
    } finally {
      if (activeProbe === probeController) activeProbe = null;
      scheduleRefresh(delayMs);
    }
  };
  const server = createServer({ apiKey: API_KEY, corsOrigin: process.env.CORS_ORIGIN ?? '' }).listen(port, HOST, () => {
    const addr = server.address();
    const boundPort = addr && typeof addr === 'object' ? addr.port : port;
    console.log(`点播 API 运行在 http://${HOST}:${boundPort}/api/v1`);
  });
  void refresh();
  const shutdown = () => {
    if (closing) return;
    closing = true;
    clearTimeout(refreshTimer);
    activeProbe?.abort();
    server.closeIdleConnections?.();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref?.();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
