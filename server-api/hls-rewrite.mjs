// 零依赖跨运行时 HLS / M3U8 检测与重写模块：不使用 node:* 内置模块，兼容 Node 20+ 与 Cloudflare Workers。
import { getMediaType } from './proxy-headers.mjs';

export const M3U8_CONTENT_TYPE = 'application/vnd.apple.mpegurl; charset=utf-8';
export const M3U8_MAX_BYTES = 2 * 1024 * 1024;
export const M3U8_MAX_CACHE_TTL = 60;
export const M3U8_SNIFF_LIMIT = 144;

const ALLOWED_URI_PROTOCOLS = new Set(['http:', 'https:']);
const EXTM3U_BYTES = Object.freeze([0x23, 0x45, 0x58, 0x54, 0x4d, 0x33, 0x55]); // #EXTM3U
const DATA_URI_ATTR_TAG_RE = /^#(?:EXT-X-KEY|EXT-X-SESSION-KEY|EXT-X-MAP)\b/i;
const ORPHAN_MEDIA_TAG_RE = /^#(?:EXTINF|EXT-X-BYTERANGE|EXT-X-STREAM-INF)\b/i;
const URI_ATTR_RE = /(^|[:,]\s*)URI="([^"]+)"/gi;

function isAsciiWhitespaceByte(byte) {
  return byte === 0x20 || (byte >= 0x09 && byte <= 0x0d);
}

export function stripUtf8Bom(text) {
  return typeof text === 'string' ? text.replace(/^\uFEFF/, '') : '';
}

export function isM3u8Payload(content) {
  return typeof content === 'string' && /^\s*#EXTM3U(?:\s|$)/.test(content.replace(/^\uFEFF/, ''));
}

export function isM3u8Url(targetUrl) {
  try {
    return new URL(targetUrl).pathname.toLowerCase().endsWith('.m3u8');
  } catch {
    const lower = String(targetUrl || '').toLowerCase();
    return lower.endsWith('.m3u8') || lower.includes('.m3u8?');
  }
}

export function isM3u8ContentType(contentType) {
  const mediaType = getMediaType(contentType);
  return (
    mediaType === 'application/vnd.apple.mpegurl' ||
    mediaType === 'application/x-mpegurl' ||
    mediaType === 'audio/mpegurl'
  );
}

export function hasExtXMedia(content) {
  return typeof content === 'string' && /#EXT-X-MEDIA:/i.test(stripUtf8Bom(content));
}

export function isMasterPlaylist(content) {
  if (typeof content !== 'string') return false;
  const normalized = stripUtf8Bom(content);
  return /#EXT-X-STREAM-INF\b/i.test(normalized) || /#EXT-X-MEDIA:/i.test(normalized);
}

/**
 * 从分块字节流数组中拷贝至多 `limit` 字节的前缀样本（兼容 Node Buffer 与 Web Uint8Array）。
 */
export function samplePrefixBytes(chunks, limit = M3U8_SNIFF_LIMIT) {
  if (!Array.isArray(chunks) || chunks.length === 0 || limit <= 0) {
    return new Uint8Array(0);
  }
  if (chunks.length === 1) {
    const first = chunks[0];
    return first.byteLength > limit ? first.subarray(0, limit) : first;
  }
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
    if (total >= limit) {
      total = limit;
      break;
    }
  }
  const sample = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    const copyLen = Math.min(chunk.byteLength, total - offset);
    if (copyLen > 0) {
      sample.set(chunk.subarray(0, copyLen), offset);
      offset += copyLen;
    }
    if (offset >= total) break;
  }
  return sample;
}

/**
 * 流式前缀嗅探：判断解码后的字节流开头是否为可选 UTF-8 BOM + 可选空白 + `#EXTM3U` + 空白。
 * 返回 `'yes'`（确认 M3U8）、`'no'`（非 M3U8，可立即透传）或 `'need_more'`（前缀仍合法，需更多字节或等待 EOF）。
 */
export function inspectM3u8Prefix(bytes, { maxLeadingWhitespace = 128 } = {}) {
  if (!bytes || typeof bytes.length !== 'number') return 'no';
  const len = bytes.length;
  if (len === 0) return 'need_more';

  let offset = 0;
  if (bytes[0] === 0xef) {
    if (len === 1) return 'need_more';
    if (bytes[1] !== 0xbb) return 'no';
    if (len === 2) return 'need_more';
    if (bytes[2] !== 0xbf) return 'no';
    offset = 3;
  }

  let wsCount = 0;
  while (offset < len && isAsciiWhitespaceByte(bytes[offset])) {
    offset++;
    wsCount++;
    if (wsCount > maxLeadingWhitespace) return 'no';
  }
  if (offset >= len) return 'need_more';

  for (let i = 0; i < EXTM3U_BYTES.length; i++) {
    if (offset + i >= len) return 'need_more';
    if (bytes[offset + i] !== EXTM3U_BYTES[i]) return 'no';
  }

  const afterTag = offset + EXTM3U_BYTES.length;
  if (afterTag >= len) return 'need_more';
  return isAsciiWhitespaceByte(bytes[afterTag]) ? 'yes' : 'no';
}

export function hasDisallowedScheme(uri) {
  const cleaned = String(uri || '').replace(/[\u0000-\u0020]+/g, '');
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(cleaned);
  if (!match) return false;
  return !ALLOWED_URI_PROTOCOLS.has(`${match[1].toLowerCase()}:`);
}

export function resolveHttpUrl(uri, baseUrl) {
  const trimmed = String(uri ?? '').trim();
  if (!trimmed) {
    return { href: null, disallowed: false };
  }
  if (hasDisallowedScheme(trimmed)) {
    return { href: null, disallowed: true };
  }
  try {
    const parsed = new URL(trimmed, baseUrl);
    if (!ALLOWED_URI_PROTOCOLS.has(parsed.protocol)) {
      return { href: null, disallowed: true };
    }
    return { href: parsed.href, disallowed: false };
  } catch {
    return { href: null, disallowed: false };
  }
}

export function resolvePlaylistUrl(uri, baseUrl) {
  return resolveHttpUrl(uri, baseUrl).href;
}

export function toProxyUrl(absUrl) {
  return `/proxy/${encodeURIComponent(absUrl)}`;
}

function classifyTagKind(upperLine) {
  if (upperLine.startsWith('#EXT-X-KEY')) return 'KEY';
  if (upperLine.startsWith('#EXT-X-MAP')) return 'MAP';
  if (upperLine.startsWith('#EXT-X-MEDIA')) return 'MEDIA';
  return 'TAG';
}

/**
 * 统一重写 M3U8 播放列表中的分片、子列表与标签 `URI="..."`（含 `#EXT-X-KEY`、`#EXT-X-MAP`、`#EXT-X-MEDIA` 等）。
 * - 自动剥离 UTF-8 BOM 并兼容 CRLF/LF；
 * - 拒绝 `file:`/`javascript:`/`ftp:`/`gopher:`/`data:` 等非 http(s) URI（可选保留 KEY/MAP 的内联 `URI="data:..."`）；
 * - 剔除非法分片/变体行时同步清理紧邻的 `#EXTINF`、`#EXT-X-BYTERANGE`、`#EXT-X-STREAM-INF`。
 */
export function rewriteM3u8Playlist(content, baseUrl, {
  rewriteUrl = absUrl => absUrl,
  onInvalidUrl = 'drop',
  preserveEmptyLines = false,
  preserveDataUriAttributes = true,
  requireHeader = false,
  onRewrite = null
} = {}) {
  const normalized = stripUtf8Bom(content);
  if (requireHeader && !isM3u8Payload(normalized)) {
    const err = new Error('上游响应不是有效的 M3U8 播放列表');
    err.status = 502;
    throw err;
  }

  const lines = normalized.split(/\r?\n/);
  const output = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      if (preserveEmptyLines || i === lines.length - 1) {
        output.push(line);
      }
      continue;
    }

    if (line.startsWith('#')) {
      const upper = line.toUpperCase();
      if (upper.startsWith('#EXTINF')) {
        output.push(line);
        continue;
      }

      const allowDataAttr = preserveDataUriAttributes && DATA_URI_ATTR_TAG_RE.test(line);
      let dropLine = false;
      const rewritten = line.replace(URI_ATTR_RE, (match, prefix, uri) => {
        const compact = uri.replace(/[\u0000-\u0020]+/g, '');
        if (allowDataAttr && /^data:/i.test(compact)) {
          return match;
        }
        const resolved = resolveHttpUrl(uri, baseUrl);
        if (resolved.disallowed) {
          dropLine = true;
          return '';
        }
        if (!resolved.href) {
          if (onInvalidUrl === 'keep') return match;
          dropLine = true;
          return '';
        }
        const nextUri = rewriteUrl(resolved.href);
        if (typeof nextUri !== 'string' || !nextUri) {
          dropLine = true;
          return '';
        }
        if (typeof onRewrite === 'function') {
          onRewrite({ kind: classifyTagKind(upper), original: uri, resolved: resolved.href, rewritten: nextUri });
        }
        return `${prefix}URI="${nextUri}"`;
      });

      if (!dropLine) {
        output.push(rewritten);
      }
      continue;
    }

    const resolved = resolveHttpUrl(line, baseUrl);
    if (resolved.disallowed) {
      while (output.length && ORPHAN_MEDIA_TAG_RE.test(output[output.length - 1])) {
        output.pop();
      }
      continue;
    }
    if (!resolved.href) {
      if (onInvalidUrl === 'keep') {
        output.push(line);
        continue;
      }
      while (output.length && ORPHAN_MEDIA_TAG_RE.test(output[output.length - 1])) {
        output.pop();
      }
      continue;
    }

    const nextUrl = rewriteUrl(resolved.href);
    if (typeof nextUrl !== 'string' || !nextUrl) {
      while (output.length && ORPHAN_MEDIA_TAG_RE.test(output[output.length - 1])) {
        output.pop();
      }
      continue;
    }
    if (typeof onRewrite === 'function') {
      onRewrite({ kind: 'URI', original: line, resolved: resolved.href, rewritten: nextUrl });
    }
    output.push(nextUrl);
  }

  return output.join('\n');
}

export function parseMasterVariants(content, baseUrl) {
  const lines = stripUtf8Bom(content).split(/\r?\n/).map(line => line.trim());
  const variants = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/^#EXT-X-STREAM-INF\b/i.test(line)) continue;

    let uri = '';
    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j];
      if (!candidate) continue;
      if (candidate.startsWith('#')) {
        if (/^#EXT-X-STREAM-INF\b/i.test(candidate)) {
          i = j - 1;
          break;
        }
        continue;
      }
      uri = candidate;
      i = j;
      break;
    }

    if (!uri) continue;
    const url = resolvePlaylistUrl(uri, baseUrl);
    if (!url) continue;
    variants.push({
      url,
      height: Number(/[:,]\s*RESOLUTION=\d+x(\d+)/i.exec(line)?.[1]) || null,
      bandwidth: Number(/[:,]\s*BANDWIDTH=(\d+)/i.exec(line)?.[1]) || 0
    });
  }

  return variants;
}

// 优先从带 RESOLUTION 的变体里选：不超过 maxHeight 的里面最清晰的；全都超过就取最低的；均无分辨率时按带宽降序
export function pickVariant(variants, maxHeight) {
  if (!Array.isArray(variants) || !variants.length) return undefined;
  const byQuality = (a, b) => (b.height || 0) - (a.height || 0) || (b.bandwidth || 0) - (a.bandwidth || 0);
  const withResolution = variants.filter(variant => Number(variant?.height) > 0).sort(byQuality);
  if (withResolution.length) {
    if (!maxHeight) return withResolution[0];
    return withResolution.find(variant => variant.height <= maxHeight) || withResolution.at(-1);
  }
  return [...variants].sort(byQuality)[0];
}

export function pickHighestBandwidthVariant(variants) {
  if (!Array.isArray(variants) || !variants.length) return undefined;
  let best = variants[0];
  for (let i = 1; i < variants.length; i++) {
    if ((variants[i]?.bandwidth || 0) >= (best?.bandwidth || 0)) {
      best = variants[i];
    }
  }
  return best;
}

export function findFallbackPlaylistUrl(content, baseUrl) {
  const lines = stripUtf8Bom(content).split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (line && !line.startsWith('#') && isM3u8Url(line)) {
      const resolved = resolvePlaylistUrl(line, baseUrl);
      if (resolved) return resolved;
    }
  }
  return null;
}
