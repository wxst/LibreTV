// 播放列表：挑清晰度、去广告、把相对地址改成完整地址。
import {
  hasExtXMedia,
  isM3u8Payload,
  parseMasterVariants,
  pickVariant,
  rewriteM3u8Playlist,
  stripUtf8Bom
} from './hls-rewrite.mjs';
import {
  buildByteLimitedCache,
  combineSignal,
  createAbortError,
  createTimeoutError
} from './http-utils.mjs';
import { HlsAdFilter } from './shared.mjs';

export const PLAYLIST_HOP_TIMEOUT_MS = 4000;
export const PLAYLIST_TOTAL_TIMEOUT_MS = 5000;
export const PLAYLIST_CACHE_TTL_MS = 25 * 1000;
const PLAYLIST_CACHE_MAX_ENTRIES = 64;
const PLAYLIST_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_CACHE_SCOPE = {};
let playlistCaches = new WeakMap();

export { pickVariant };

function getPlaylistCache(fetchText) {
  const scope = (typeof fetchText === 'function' || (typeof fetchText === 'object' && fetchText !== null))
    ? fetchText
    : DEFAULT_CACHE_SCOPE;
  let scoped = playlistCaches.get(scope);
  if (!scoped) {
    scoped = buildByteLimitedCache({
      maxEntries: PLAYLIST_CACHE_MAX_ENTRIES,
      maxBytes: PLAYLIST_CACHE_MAX_BYTES,
      ttlMs: PLAYLIST_CACHE_TTL_MS
    });
    playlistCaches.set(scope, scoped);
  }
  return scoped;
}

export function clearPlaylistCache() {
  playlistCaches = new WeakMap();
}

function buildPlaylistCacheKey(url, maxHeight) {
  const height = Number(maxHeight);
  const normalizedHeight = Number.isFinite(height) && height > 0 ? Math.floor(height) : '';
  return `${String(url)}|${normalizedHeight}`;
}

export function absolutize(body, baseUrl) {
  return rewriteM3u8Playlist(body, baseUrl, {
    onInvalidUrl: 'keep',
    preserveEmptyLines: true,
    preserveDataUriAttributes: true
  });
}

export async function loadPlaylist(url, maxHeight, fetchText, signal, { totalTimeoutMs = PLAYLIST_TOTAL_TIMEOUT_MS, bypassCache = false } = {}) {
  if (signal?.aborted) throw createAbortError(signal);
  const cacheKey = buildPlaylistCacheKey(url, maxHeight);
  const cache = !bypassCache ? getPlaylistCache(fetchText) : null;
  if (cache) {
    const hit = cache.get(cacheKey);
    if (hit) return { ...hit };
  }
  const budgetMs = Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0
    ? totalTimeoutMs
    : PLAYLIST_TOTAL_TIMEOUT_MS;
  const startedAt = Date.now();
  const { signal: activeSignal, cleanup } = combineSignal(budgetMs, signal);
  const get = async target => {
    if (activeSignal?.aborted) throw createAbortError(activeSignal);
    const remaining = Math.max(0, budgetMs - (Date.now() - startedAt));
    if (remaining <= 0) throw createTimeoutError();
    const hopTimeout = Math.min(PLAYLIST_HOP_TIMEOUT_MS, remaining);
    let result;
    try {
      result = await fetchText(target, { timeout: hopTimeout, accept: '*/*', ...(activeSignal ? { signal: activeSignal } : {}) });
    } catch (error) {
      if (activeSignal?.aborted && !signal?.aborted) {
        throw createAbortError(activeSignal);
      }
      throw error;
    }
    if (!isM3u8Payload(result.body)) throw new Error('返回的不是播放列表');
    return { body: stripUtf8Bom(result.body), url: result.url || target };
  };
  const saveAndReturn = payload => {
    if (cache) {
      const bytes = (typeof payload.content === 'string' ? payload.content.length * 2 : 0) + cacheKey.length * 2;
      cache.set(cacheKey, payload, bytes);
    }
    return { ...payload };
  };
  try {
    let current = await get(url);
    let height = null;
    for (let depth = 0; depth < 3; depth++) {
      const variants = parseMasterVariants(current.body, current.url);
      if (!variants.length) break;
      // 音轨、字幕单独成列表的，只取一条子列表会没有声音，原样交给播放器
      if (hasExtXMedia(current.body)) {
        return saveAndReturn({
          content: absolutize(current.body, current.url),
          height: pickVariant(variants, maxHeight).height,
          seconds: null,
          adSeconds: 0
        });
      }
      const variant = pickVariant(variants, maxHeight);
      height = variant.height || height;
      current = await get(variant.url);
    }
    const filtered = HlsAdFilter.filterPlaylist(current.body, current.url);
    const content = absolutize(filtered.content, current.url);
    const seconds = [...content.matchAll(/#EXTINF:([\d.]+)/g)].reduce((sum, match) => sum + Number(match[1]), 0);
    if (!(seconds > 0)) throw new Error('播放列表里没有视频');
    return saveAndReturn({ content, height, seconds: Math.round(seconds), adSeconds: Math.round(filtered.removedSeconds) });
  } finally {
    cleanup();
  }
}
