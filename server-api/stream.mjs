// 播放列表：挑清晰度、去广告、把相对地址改成完整地址。
import {
  hasExtXMedia,
  isM3u8Payload,
  parseMasterVariants,
  pickVariant,
  rewriteM3u8Playlist,
  stripUtf8Bom
} from './hls-rewrite.mjs';
import { combineSignal, createAbortError } from './http-utils.mjs';
import { HlsAdFilter } from './shared.mjs';

export const PLAYLIST_HOP_TIMEOUT_MS = 4000;
export const PLAYLIST_TOTAL_TIMEOUT_MS = 5000;

export { pickVariant };

function createPlaylistTimeoutError() {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  }
  return Object.assign(new Error('TimeoutError'), { name: 'TimeoutError' });
}

export function absolutize(body, baseUrl) {
  return rewriteM3u8Playlist(body, baseUrl, {
    onInvalidUrl: 'keep',
    preserveEmptyLines: true,
    preserveDataUriAttributes: true
  });
}

export async function loadPlaylist(url, maxHeight, fetchText, signal, { totalTimeoutMs = PLAYLIST_TOTAL_TIMEOUT_MS } = {}) {
  const budgetMs = Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0
    ? totalTimeoutMs
    : PLAYLIST_TOTAL_TIMEOUT_MS;
  const startedAt = Date.now();
  const { signal: activeSignal, cleanup } = combineSignal(budgetMs, signal);
  const get = async target => {
    if (activeSignal?.aborted) throw createAbortError(activeSignal);
    const remaining = Math.max(0, budgetMs - (Date.now() - startedAt));
    if (remaining <= 0) throw createPlaylistTimeoutError();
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
  try {
    let current = await get(url);
    let height = null;
    for (let depth = 0; depth < 3; depth++) {
      const variants = parseMasterVariants(current.body, current.url);
      if (!variants.length) break;
      // 音轨、字幕单独成列表的，只取一条子列表会没有声音，原样交给播放器
      if (hasExtXMedia(current.body)) {
        return { content: absolutize(current.body, current.url), height: pickVariant(variants, maxHeight).height, seconds: null, adSeconds: 0 };
      }
      const variant = pickVariant(variants, maxHeight);
      height = variant.height || height;
      current = await get(variant.url);
    }
    const filtered = HlsAdFilter.filterPlaylist(current.body, current.url);
    const content = absolutize(filtered.content, current.url);
    const seconds = [...content.matchAll(/#EXTINF:([\d.]+)/g)].reduce((sum, match) => sum + Number(match[1]), 0);
    if (!(seconds > 0)) throw new Error('播放列表里没有视频');
    return { content, height, seconds: Math.round(seconds), adSeconds: Math.round(filtered.removedSeconds) };
  } finally {
    cleanup();
  }
}
