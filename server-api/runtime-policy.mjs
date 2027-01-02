// 零依赖跨运行时隐身模式与路径白名单策略模块：不使用 node:* 内置模块，兼容 Node 20+ 与 Cloudflare Workers。
import {
  SESSION_COOKIE_NAME,
  parseCookies,
  resolvePasswordHash,
  verifySessionToken
} from './auth.mjs';

export const ALLOWED_STATIC_DIRS = Object.freeze(['css', 'js', 'libs', 'image', 'download']);
export const ALLOWED_STATIC_PREFIXES = Object.freeze(ALLOWED_STATIC_DIRS.map(dir => `/${dir}/`));
export const MIN_API_KEY_LENGTH = 16;

export const ALLOWED_ROOT_FILES = Object.freeze([
  'about.html',
  'cast.html',
  'watch.html',
  'offline.html',
  'manifest.json',
  'service-worker.js',
  'robots.txt',
  'VERSION.txt'
]);

export const STEALTH_ROOT_FILES = Object.freeze([
  'VERSION.txt',
  'about.html',
  'manifest.json',
  'cast.html',
  'watch.html',
  'offline.html',
  'service-worker.js'
]);

// 含 window.__ENV__.PASSWORD = "{{PASSWORD}}" 注入的入口 HTML（需剥离条件请求头并强 no-store）
export const ENV_INJECTED_HTML_PATHS = Object.freeze([
  '/',
  '/index.html',
  '/player.html',
  '/player',
  '/diagnostics.html',
  '/diagnostics'
]);

// 不含 {{PASSWORD}} 注入的纯静态 HTML
export const STATIC_HTML_PATHS = Object.freeze([
  '/about.html',
  '/about',
  '/watch.html',
  '/watch',
  '/cast.html',
  '/cast',
  '/offline.html',
  '/offline'
]);

export const ALLOWED_STATIC_PATHS = Object.freeze([
  '/manifest.json',
  '/robots.txt',
  '/service-worker.js',
  '/VERSION.txt'
]);

// 启用 STEALTH_MODE=1 时未登录一律返回 404 Not Found + no-store，已登录返回 private, no-store
export const STEALTH_PROTECTED_PATHS = Object.freeze([
  '/VERSION.txt',
  '/manifest.json',
  '/service-worker.js',
  '/about.html',
  '/about',
  '/cast.html',
  '/cast',
  '/watch.html',
  '/watch',
  '/offline.html',
  '/offline',
  '/player.html',
  '/player',
  '/diagnostics.html',
  '/diagnostics'
]);

const STEALTH_PROTECTED_PATH_SET = new Set(STEALTH_PROTECTED_PATHS);
export const ALLOWED_ROOT_FILE_SET = new Set(ALLOWED_ROOT_FILES);
export const STEALTH_ROOT_FILE_SET = new Set(STEALTH_ROOT_FILES);
export const ALLOWED_STATIC_DIR_SET = new Set(ALLOWED_STATIC_DIRS);
export const ENV_INJECTED_HTML_PATH_SET = new Set(ENV_INJECTED_HTML_PATHS);
export const STATIC_HTML_PATH_SET = new Set(STATIC_HTML_PATHS);
export const ALLOWED_HTML_PATH_SET = new Set([...ENV_INJECTED_HTML_PATHS, ...STATIC_HTML_PATHS]);
export const ALLOWED_STATIC_PATH_SET = new Set(ALLOWED_STATIC_PATHS);

export function parseBooleanEnv(raw) {
  return ['1', 'true', 'yes', 'on'].includes(String(raw ?? '').trim().toLowerCase());
}

export function isStealthMode(envOrFlag) {
  if (typeof envOrFlag === 'boolean') return envOrFlag;
  if (envOrFlag && typeof envOrFlag === 'object') {
    return parseBooleanEnv(envOrFlag.STEALTH_MODE);
  }
  return parseBooleanEnv(envOrFlag);
}

export function isStealthApiHidden(stealthMode, apiKey = '') {
  const stealth = isStealthMode(stealthMode);
  const key = typeof apiKey === 'string' ? apiKey.trim() : String(apiKey ?? '').trim();
  return stealth && key.length < MIN_API_KEY_LENGTH;
}

export function stealthErrorText(stealthMode, defaultMessage, neutralMessage) {
  return stealthMode ? neutralMessage : defaultMessage;
}

export function isSearchRoute(pathname, decodedPath = pathname) {
  return (
    typeof pathname === 'string' &&
    typeof decodedPath === 'string' &&
    pathname.startsWith('/s=') &&
    pathname.length > 3 &&
    !pathname.slice(3).includes('/') &&
    !decodedPath.slice(3).includes('/')
  );
}

export function isStealthProtectedPath(pathname, decodedPath = pathname) {
  const raw = String(pathname || '');
  const decoded = String(decodedPath ?? raw);
  if (STEALTH_PROTECTED_PATH_SET.has(raw) || STEALTH_PROTECTED_PATH_SET.has(decoded)) {
    return true;
  }
  if (isSearchRoute(raw, decoded)) {
    return true;
  }
  return (
    raw === '/download' ||
    raw.startsWith('/download/') ||
    decoded === '/download' ||
    decoded.startsWith('/download/')
  );
}

export function getSessionCookie(cookieHeader, cookieName = SESSION_COOKIE_NAME) {
  const cookies = parseCookies(cookieHeader || '');
  return cookies[cookieName] || '';
}

export function shouldEmitLogoutClearCookie({ stealthMode = false, cookieHeader = '', cookieName = SESSION_COOKIE_NAME } = {}) {
  return !stealthMode || Boolean(getSessionCookie(cookieHeader, cookieName));
}

export async function verifySessionFromCookieHeader(
  cookieHeader,
  {
    canonicalHash = '',
    password = '',
    passwordHash = '',
    sessionSecret = '',
    now = Date.now(),
    cookieName = SESSION_COOKIE_NAME,
    verifyToken = verifySessionToken
  } = {}
) {
  const resolvedHash = canonicalHash || await resolvePasswordHash({ password, passwordHash });
  if (!resolvedHash) {
    return { configured: false, authenticated: false, canonicalHash: '', hasCookie: false };
  }
  const token = getSessionCookie(cookieHeader, cookieName);
  if (!token) {
    return { configured: true, authenticated: false, canonicalHash: resolvedHash, hasCookie: false };
  }
  const authenticated = await verifyToken(
    token,
    resolvedHash,
    now,
    typeof sessionSecret === 'string' ? sessionSecret.trim() : ''
  );
  return { configured: true, authenticated, canonicalHash: resolvedHash, hasCookie: true };
}

export async function verifyWebRequestSession(request, env = {}, options = {}) {
  const opts = typeof options === 'number' ? { now: options } : (options || {});
  return verifySessionFromCookieHeader(request?.headers?.get?.('Cookie') || '', {
    password: env.PASSWORD || '',
    passwordHash: env.PASSWORD_HASH || '',
    sessionSecret: typeof env.SESSION_SECRET === 'string' ? env.SESSION_SECRET.trim() : '',
    ...opts
  });
}
