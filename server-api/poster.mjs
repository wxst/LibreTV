// 海报取图与校验模块（零 node:* 依赖，兼容 Cloudflare Workers 与 Node 20+）。
// 仅按片目 id 或 douban_id 取图，不接受任意网址；严格核对魔数、上限 2 MiB、超时 6 秒。
import { buildByteLimitedCache, combineSignal, createInFlightCoalescer } from './http-utils.mjs';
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
const SOURCE_POSTER_TIMEOUT_WITH_FALLBACK_MS = 2200;
const SOURCE_POSTER_TIMEOUT_SOLO_MS = 4500;
const POSTER_CACHE_TTL_MS = 30 * 60 * 1000;
const POSTER_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const POSTER_CACHE_MAX_ENTRIES = 120;
const FALLBACK_DOUBAN_CACHE_TTL_MS = 10 * 60 * 1000;
const FALLBACK_DOUBAN_CACHE_MAX_BYTES = 64 * 1024;
const FALLBACK_DOUBAN_CACHE_MAX_ENTRIES = 500;

const posterCache = buildByteLimitedCache({
  maxEntries: POSTER_CACHE_MAX_ENTRIES,
  maxBytes: POSTER_CACHE_MAX_BYTES,
  ttlMs: POSTER_CACHE_TTL_MS
});

// 短 TTL 记录因源站图床全挂回退到豆瓣的 id -> doubanId 映射，避免后续不同 width 请求重复等死源
const fallbackDoubanCache = buildByteLimitedCache({
  maxEntries: FALLBACK_DOUBAN_CACHE_MAX_ENTRIES,
  maxBytes: FALLBACK_DOUBAN_CACHE_MAX_BYTES,
  ttlMs: FALLBACK_DOUBAN_CACHE_TTL_MS
});

const inFlightPosters = createInFlightCoalescer();

export function clearPosterCache() {
  posterCache.clear();
  fallbackDoubanCache.clear();
  inFlightPosters.clear();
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
  if (!isValidPublicUrl(rawUrl)) return { ok: false, status: 403, ssrfBlocked: true };
  const started = Date.now();
  const { signal: attemptSignal, cleanup } = combineSignal(timeout, signal);
  try {
    const res = await fetchBinary(rawUrl, {
      timeout,
      accept: 'image/webp,image/jpeg,image/png,*/*',
      ...(referer ? { referer } : {}),
      signal: attemptSignal,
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
    return {
      ok: false,
      status: Number(error?.status) || 0,
      ssrfBlocked: Boolean(error?.ssrfBlocked || error?.cause?.ssrfBlocked),
      elapsedMs: Date.now() - started
    };
  } finally {
    cleanup();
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
  // 若是被 SSRF 拦截（如重定向到私有地址），去掉 Referer 重试无意义，直接跳过
  const remaining = timeout - (Date.now() - started);
  if (!douban && first.status === 403 && !first.ssrfBlocked && remaining > 400 && !signal?.aborted) {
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
    const canFallbackToDouban = Boolean(meta.title && typeof fetchText === 'function');
    if (urls.length > 0 && !activeSignal?.aborted) {
      const raceTimeout = remaining(
        canFallbackToDouban ? SOURCE_POSTER_TIMEOUT_WITH_FALLBACK_MS : SOURCE_POSTER_TIMEOUT_SOLO_MS
      );
      if (raceTimeout > 0) {
        if (urls.length === 1) {
          const img = await fetchValidatedImage(urls[0], {
            fetchBinary,
            signal: activeSignal,
            timeout: raceTimeout,
            isDouban: isDoubanHost(urls[0])
          });
          if (img) return { ...img, source: 'source' };
        } else {
          // 2 个源站候选图床并发 Promise.any 竞速（最多 2.2s），胜出即中止另一路，为豆瓣兜底保留 ~3.8s 预算
          const raceController = new AbortController();
          const { signal: raceSignal, cleanup: cleanupRace } = combineSignal(activeSignal, raceController.signal);
          try {
            const img = await Promise.any(urls.map(async candidateUrl => {
              const fetched = await fetchValidatedImage(candidateUrl, {
                fetchBinary,
                signal: raceSignal,
                timeout: raceTimeout,
                isDouban: isDoubanHost(candidateUrl)
              });
              if (!fetched) throw new Error('poster candidate unavailable');
              return fetched;
            }));
            return { ...img, source: 'source' };
          } catch {
            // 源站候选均失败，继续走豆瓣严格匹配兜底
          } finally {
            raceController.abort();
            cleanupRace();
          }
        }
      }
    }

    // 资源站图取不到时按片名 + 年份严格匹配豆瓣海报兜底，宁缺毋滥
    if (activeSignal?.aborted || remaining(4000) <= 200) return null;
    const matched = await resolveDoubanSubjectByTitleYear(meta.title, meta.year, meta.kind, fetchText, activeSignal, {
      failOpen: true
    });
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
    return fallbackImg
      ? { ...fallbackImg, source: 'douban_fallback', doubanId: matched.douban_id, bucket: sizeBucket(width) }
      : null;
  } finally {
    cleanup();
  }
}

async function loadDoubanFallbackForSize(sizedKey, fallbackDoubanId, width, scope, context) {
  const sizedHit = posterCache.get(sizedKey);
  if (sizedHit) return buildPosterResponse(sizedHit);
  const sizedResult = await inFlightPosters.run(
    scope,
    sizedKey,
    reqSignal => fetchPosterUncached(
      { douban_id: fallbackDoubanId, width },
      { ...context, signal: reqSignal }
    ).then(fetched => {
      if (!fetched) return null;
      const cached = { bytes: fetched.bytes, mime: fetched.mime, source: 'douban_fallback' };
      posterCache.set(sizedKey, cached, cached.bytes.byteLength);
      return cached;
    }),
    context?.signal
  );
  return sizedResult ? buildPosterResponse(sizedResult) : null;
}

export async function loadPoster(params, context) {
  const { id, douban_id: doubanId, width } = params || {};
  const bucket = sizeBucket(width);
  const scope = [context?.fetchBinary, context?.fetchText];

  if (doubanId) {
    const cacheKey = `d:${doubanId}:w${bucket}`;
    const hit = posterCache.get(cacheKey);
    if (hit) return buildPosterResponse(hit);

    const result = await inFlightPosters.run(
      scope,
      cacheKey,
      reqSignal => fetchPosterUncached(params, { ...context, signal: reqSignal }).then(fetched => {
        if (fetched) {
          const cached = { bytes: fetched.bytes, mime: fetched.mime, source: fetched.source };
          posterCache.set(cacheKey, cached, cached.bytes.byteLength);
        }
        return fetched;
      }),
      context?.signal
    );
    return result ? buildPosterResponse(result) : null;
  }

  if (!id) return null;

  // 资源站直取图不受 width 影响，统一共用 i:${id} 缓存键；仅豆瓣缩放兜底图按尺寸分桶缓存
  const sharedKey = `i:${id}`;
  const sizedKey = `i:${id}:w${bucket}`;
  const hit = posterCache.get(sharedKey) || posterCache.get(sizedKey);
  if (hit) return buildPosterResponse(hit);

  // 近期已确认源站图床失效并回退豆瓣的片目，跨尺寸直接走豆瓣缩放图，避免再次等死源超时
  const cachedFallbackDoubanId = fallbackDoubanCache.get(id);
  if (cachedFallbackDoubanId) {
    return loadDoubanFallbackForSize(sizedKey, cachedFallbackDoubanId, width, scope, context);
  }

  const result = await inFlightPosters.run(
    scope,
    sharedKey,
    reqSignal => fetchPosterUncached(params, { ...context, signal: reqSignal }).then(fetched => {
      if (fetched) {
        const cached = { bytes: fetched.bytes, mime: fetched.mime, source: fetched.source };
        const storeKey = fetched.source === 'source' ? sharedKey : `i:${id}:w${fetched.bucket || bucket}`;
        posterCache.set(storeKey, cached, cached.bytes.byteLength);
        if (fetched.source === 'douban_fallback' && isValidDoubanId(fetched.doubanId)) {
          fallbackDoubanCache.set(id, fetched.doubanId, (String(id).length + String(fetched.doubanId).length) * 2);
        }
      }
      return fetched;
    }),
    context?.signal
  );

  // 并发不同 width 共用同一次源站探测且回退到豆瓣时，若命中尺寸桶与当前请求不符，按需补拉对应尺寸的豆瓣图
  if (result && result.source === 'douban_fallback' && result.bucket && result.bucket !== bucket && result.doubanId) {
    return loadDoubanFallbackForSize(sizedKey, result.doubanId, width, scope, context);
  }

  return result ? buildPosterResponse(result) : null;
}
