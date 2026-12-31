// Node 专用网络与反代信任辅助模块（依赖 node:net）：严禁被任何 Cloudflare Workers 共享模块导入。
import net from 'node:net';

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function normalizeIpAddress(raw) {
  let ip = String(raw || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const zoneIndex = ip.indexOf('%');
  if (zoneIndex !== -1) ip = ip.slice(0, zoneIndex);
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice(7);
    if (net.isIPv4(mapped)) return mapped;
  }
  return ip;
}

function addLoopbackSubnets(blockList) {
  blockList.addSubnet('127.0.0.0', 8, 'ipv4');
  blockList.addAddress('::1', 'ipv6');
}

function addPrivateSubnets(blockList) {
  addLoopbackSubnets(blockList);
  blockList.addSubnet('10.0.0.0', 8, 'ipv4');
  blockList.addSubnet('172.16.0.0', 12, 'ipv4');
  blockList.addSubnet('192.168.0.0', 16, 'ipv4');
  blockList.addSubnet('fc00::', 7, 'ipv6');
  blockList.addSubnet('fe80::', 10, 'ipv6');
}

export function parseTrustProxySetting(raw, { onInvalid } = {}) {
  if (raw === true) return { mode: 'always', list: null };
  if (raw === false) return { mode: 'never', list: null };
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value || value === 'auto') return { mode: 'loopback', list: null };
  if (['1', 'true', 'yes', 'on', '*', 'always'].includes(value)) return { mode: 'always', list: null };
  if (['0', 'false', 'no', 'off', 'never'].includes(value)) return { mode: 'never', list: null };

  const blockList = new net.BlockList();
  let count = 0;
  for (const rawEntry of value.split(',')) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (entry === 'loopback') {
      addLoopbackSubnets(blockList);
      count++;
      continue;
    }
    if (entry === 'private') {
      addPrivateSubnets(blockList);
      count++;
      continue;
    }
    const slash = entry.indexOf('/');
    if (slash !== -1) {
      const ipPart = normalizeIpAddress(entry.slice(0, slash));
      const prefixStr = entry.slice(slash + 1).trim();
      if (!/^\d+$/.test(prefixStr)) continue;
      const prefix = Number(prefixStr);
      const family = net.isIP(ipPart);
      if (family === 4 && prefix >= 0 && prefix <= 32) {
        blockList.addSubnet(ipPart, prefix, 'ipv4');
        count++;
      } else if (family === 6 && prefix >= 0 && prefix <= 128) {
        blockList.addSubnet(ipPart, prefix, 'ipv6');
        count++;
      }
      continue;
    }
    const ipPart = normalizeIpAddress(entry);
    const family = net.isIP(ipPart);
    if (family === 4) {
      blockList.addAddress(ipPart, 'ipv4');
      count++;
    } else if (family === 6) {
      blockList.addAddress(ipPart, 'ipv6');
      count++;
    }
  }
  if (count === 0) {
    if (typeof onInvalid === 'function') {
      onInvalid(raw);
    } else {
      console.warn('警告: TRUST_PROXY 配置无效，已回退为拒绝转发头');
    }
    return { mode: 'never', list: null };
  }
  return { mode: 'list', list: blockList };
}

export function isTrustedProxyAddress(remoteAddress, setting) {
  if (!setting || setting.mode === 'never') return false;
  if (setting.mode === 'always') return true;
  const raw = String(remoteAddress || '').trim().toLowerCase();
  const normalized = normalizeIpAddress(raw);
  if (!normalized) return false;
  if (setting.mode === 'loopback') {
    return LOOPBACK_ADDRESSES.has(raw) ||
      normalized === '::1' ||
      (net.isIPv4(normalized) && normalized.startsWith('127.'));
  }
  const family = net.isIP(normalized);
  if (family === 4) return setting.list.check(normalized, 'ipv4');
  if (family === 6) return setting.list.check(normalized, 'ipv6');
  return false;
}

export function isTrustedProxyRequest(req, setting) {
  return isTrustedProxyAddress(req?.socket?.remoteAddress, setting);
}

export function isSecureProxyRequest(req, setting) {
  if (req?.socket?.encrypted) return true;
  if (!isTrustedProxyRequest(req, setting)) return false;
  const protoHeader = String(req?.headers?.['x-forwarded-proto'] || '').trim();
  if (!protoHeader) return false;
  const parts = protoHeader.split(',').map(part => part.trim().toLowerCase()).filter(Boolean);
  return parts[parts.length - 1] === 'https';
}
