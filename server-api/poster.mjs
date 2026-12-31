// 海报取图与校验模块（零 node:* 依赖，兼容 Cloudflare Workers 与 Node 20+）。
// 仅按片目 id 或 douban_id 取图，不接受任意网址；严格核对魔数、上限 2 MiB、超时 6 秒。
import { buildByteLimitedCache, combineSignal } from './http-utils.mjs';
import { isValidPublicUrl } from './ssrf.mjs';
import * as catalog from './catalog.mjs';
import {
  DOUBAN_REFERER,
  fetchDoubanSubjectDetail,
  getCachedDoubanPosterUrl,
  isDefaultDoubanPoster,
  isValidDoubanId,
  normalizeDoubanPosterUrl,
  resolveDoubanSubjectByTitleYear,
  extractRawPosterUrl
} from './douban.mjs';

export const POSTER_MAX_BYTES = 2 * 1024 * 1024;
export const POSTER_TIMEOUT_MS = 6000;
const POSTER_CACHE_TTL_MS = 30 * 60 * 1000;
const POSTER_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const POSTER_CACHE_MAX_ENTRIES = 120;

const posterCache = buildByteLimitedCache({
  maxEntries: POSTER_CACHE_MAX_ENTRIES,
  maxBytes: POSTER_CACHE_MAX_BYTES,
  ttlMs: POSTER_CACHE_TTL_MS
});

let inFlightPosters = new Map();

export function clearPosterCache() {
  posterCache.clear();
  inFlightPosters = new Map();
}

export function detectImageMime(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12) return null;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function sizeBucket(width) {
  return Number(width) > 320 ? 'm' : 's';
}

function isDoubanHost(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return /(?:^|\.)douban(?:io)?\.com$/.test(host);
  } catch {
    return false;
  }
}

async function fetchSingleImage(rawUrl, { fetchBinary, signal, timeout, maxBytes, referer }) {
  if (!isValidPublicUrl(rawUrl)) return { ok: false, status: 403 };
  const started = Date.now();
  try {
    const res = await fetchBinary(rawUrl, {
      timeout,
      accept: 'image/webp,image/jpeg,image/png,*/*',
      ...(referer ? { referer } : {}),
      signal,
      maxBytes
    });
    const bytes = res?.bytes instanceof Uint8Array
      ? res.bytes
      : (res?.bytes ? new Uint8Array(res.bytes) : null);
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
      return { ok: false, status: 0 };
    }
    const mime = detectImageMime(bytes);
    if (!mime) return { ok: false, status: 0 };
    return { ok: true, bytes, mime, elapsedMs: Date.now() - started };
  } catch (error) {
    return { ok: false, status: Number(error?.status) || 0, elapsedMs: Date.now() - started };
  }
}

async function fetchValidatedImage(rawUrl, { fetchBinary, signal, timeout = POSTER_TIMEOUT_MS, maxBytes = POSTER_MAX_BYTES, isDouban = false } = {}) {
  if (typeof fetchBinary !== 'function' || !isValidPublicUrl(rawUrl)) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const douban = isDouban || isDoubanHost(rawUrl);
  const initialReferer = douban ? DOUBAN_REFERER : `${parsed.origin}/`;
  const started = Date.now();
  const first = await fetchSingleImage(rawUrl, {
    fetchBinary,
    signal,
    timeout,
    maxBytes,
    referer: initialReferer
  });
  if (first.ok) return { bytes: first.bytes, mime: first.mime };

  // 部分资源站防盗链反而拒绝带 Referer 的请求：403 时在剩余超时预算内去掉 Referer 重试一次
  const remaining = timeout - (Date.now() - started);
  if (!douban && first.status === 403 && remaining > 400 && !signal?.aborted) {
    const retry = await fetchSingleImage(rawUrl, {
      fetchBinary,
      signal,
      timeout: remaining,
      maxBytes,
      referer: undefined
    });
    if (retry.ok) return { bytes: retry.bytes, mime: retry.mime };
  }
  return null;
}

function buildPosterResponse({ bytes, mime, source }) {
  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': mime,
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
      'x-poster-source': source
    }
  });
}

async function fetchPosterUncached({ id, douban_id: doubanId, width }, { fetchText, fetchBinary, signal }) {
  const { signal: activeSignal, cleanup } = combineSignal(POSTER_TIMEOUT_MS, signal);
  const started = Date.now();
  const remaining = (cap = POSTER_TIMEOUT_MS) => Math.max(0, Math.min(cap, POSTER_TIMEOUT_MS - (Date.now() - started)));

  try {
    if (doubanId) {
      if (!isValidDoubanId(doubanId)) return null;
      let rawUrl = getCachedDoubanPosterUrl(doubanId);
      if (!rawUrl || isDefaultDoubanPoster(rawUrl)) {
        try {
          const detail = await fetchDoubanSubjectDetail(doubanId, fetchText, activeSignal);
          rawUrl = extractRawPosterUrl(detail);
        } catch {
          return null;
        }
      }
      if (!rawUrl || isDefaultDoubanPoster(rawUrl)) return null;
      const targetUrl = normalizeDoubanPosterUrl(rawUrl, width) || rawUrl;
      const timeout = remaining(POSTER_TIMEOUT_MS);
      if (timeout <= 0) return null;
      const img = await fetchValidatedImage(targetUrl, {
        fetchBinary,
        signal: activeSignal,
        timeout,
        isDouban: true
      });
      return img ? { ...img, source: 'douban' } : null;
    }

    if (!id) return null;
    let meta = catalog.getItemPosters(id);
    if (!meta) {
      let item = catalog.getCachedItem(id);
      if (!item) {
        try {
          item = await catalog.getItem(id, fetchText, activeSignal);
        } catch {
          return null;
        }
      }
      if (!item) return null;
      catalog.summarize([item]);
      meta = catalog.getItemPosters(id);
    }
    if (!meta) return null;

    const urls = Array.isArray(meta.urls) ? meta.urls.slice(0, 2) : [];
    for (const candidateUrl of urls) {
      if (activeSignal?.aborted) return null;
      const timeout = remaining(4500);
      if (timeout <= 0) break;
      const img = await fetchValidatedImage(candidateUrl, {
        fetchBinary,
        signal: activeSignal,
        timeout,
        isDouban: isDoubanHost(candidateUrl)
      });
      if (img) return { ...img, source: 'source' };
    }

    // 资源站图取不到时按片名 + 年份严格匹配豆瓣海报兜底，宁缺毋滥
    if (activeSignal?.aborted || remaining(4000) <= 200) return null;
    const matched = await resolveDoubanSubjectByTitleYear(meta.title, meta.year, meta.kind, fetchText, activeSignal);
    if (!matched?.posterUrl || isDefaultDoubanPoster(matched.posterUrl)) return null;
    const fallbackUrl = normalizeDoubanPosterUrl(matched.posterUrl, width) || matched.posterUrl;
    const timeout = remaining(4000);
    if (timeout <= 0) return null;
    const fallbackImg = await fetchValidatedImage(fallbackUrl, {
      fetchBinary,
      signal: activeSignal,
      timeout,
      isDouban: true
    });
    return fallbackImg ? { ...fallbackImg, source: 'douban_fallback' } : null;
  } finally {
    cleanup();
  }
}

export async function loadPoster(params, context) {
  const { id, douban_id: doubanId, width } = params || {};
  const cacheKey = doubanId ? `d:${doubanId}:w${sizeBucket(width)}` : `i:${id}:w${sizeBucket(width)}`;
  const hit = posterCache.get(cacheKey);
  if (hit) return buildPosterResponse(hit);

  const canShare = !context?.signal;
  let promise = canShare ? inFlightPosters.get(cacheKey) : null;
  if (!promise) {
    promise = fetchPosterUncached(params, context).then(result => {
      if (result) {
        posterCache.set(cacheKey, result, result.bytes.byteLength);
      }
      return result;
    }).finally(() => {
      if (inFlightPosters.get(cacheKey) === promise) inFlightPosters.delete(cacheKey);
    });
    if (canShare) {
      inFlightPosters.set(cacheKey, promise);
      promise.catch(() => {});
    }
  }

  const result = await promise;
  return result ? buildPosterResponse(result) : null;
}
