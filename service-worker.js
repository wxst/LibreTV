const APP_VERSION = '202701021220';
const APP_SHELL_CACHE = `libretv-shell-${APP_VERSION}`;
const OFFLINE_URL = '/offline.html';

const DYNAMIC_HTML_PATHS = new Set([
  '/',
  '/index.html',
  '/player.html',
  '/diagnostics.html'
]);

const APP_SHELL_ASSETS = [
  OFFLINE_URL,
  '/manifest.json',
  '/image/logo.png',
  '/image/logo-black.png',
  '/image/icon-192.png',
  '/image/icon-512-maskable.png'
];

// Known versioned app routes are excluded from install precaching and never fall back to
// stale cross-version caches on transient network errors. The /js/* and /css/* entries
// below are already covered by prefix checks in isVersionedAppAsset(), and are retained
// temporarily only to satisfy existing regex assertions in test/*.test.mjs.
const VERSIONED_APP_ASSETS = new Set([
  '/cast.html',
  '/watch.html',
  '/about.html',
  '/css/tailwind.css',
  '/css/theme.css',
  '/js/source-speed.js',
  '/js/source-availability.js',
  '/js/source-hosts.js',
  '/js/player-recommendations.js',
  '/js/mobile-fullscreen.js',
  '/js/config-manager.js',
  '/js/source-health.js',
  '/js/hls-ad-filter.js',
  '/js/player-enhancements.js',
  '/js/player-stats.js',
  '/js/player-download.js',
  '/js/video-enhance.js',
  '/js/danmaku.js',
  '/js/cast-receiver.js',
  '/js/diagnostics.js',
  '/js/app-cast.js',
  '/js/douban-filter.js'
]);

function getAppBasePath() {
  try {
    const scope = self.registration?.scope;
    if (scope) {
      const parsed = new URL(scope);
      const pathname = parsed.pathname || '/';
      return pathname.endsWith('/') ? pathname : `${pathname}/`;
    }
    const swUrl = self.location?.href;
    if (swUrl) {
      const parsed = new URL(swUrl);
      const idx = parsed.pathname.lastIndexOf('/');
      return idx >= 0 ? parsed.pathname.slice(0, idx + 1) : '/';
    }
  } catch {
    // Fallback to root when running in minimal test sandboxes.
  }
  return '/';
}

function resolveAppAsset(relPath) {
  const base = getAppBasePath();
  const rel = String(relPath || '').replace(/^\/+/, '');
  return rel ? `${base}${rel}` : base;
}

function toAppRelativePathname(pathname) {
  const lower = String(pathname || '').toLowerCase();
  const base = getAppBasePath().toLowerCase();
  if (base !== '/') {
    if (lower.startsWith(base)) {
      return `/${lower.slice(base.length)}`;
    }
    if (`${lower}/` === base) {
      return '/';
    }
  }
  return lower;
}

function isNetworkOnlyRequest(request) {
  const url = new URL(request.url);
  const pathname = toAppRelativePathname(url.pathname);

  return (
    pathname === '/version.txt' ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/proxy/') ||
    pathname.startsWith('/download/') ||
    pathname.includes('/api.php/') ||
    pathname.endsWith('.m3u8') ||
    pathname.endsWith('.ts') ||
    pathname.endsWith('.m4s') ||
    pathname.endsWith('.mp4') ||
    pathname.endsWith('.webm') ||
    request.destination === 'video' ||
    request.destination === 'audio'
  );
}

// Pages carrying server-injected window.__ENV__ flags must never be served stale from cache.
function isDynamicEnvRequest(request) {
  const pathname = toAppRelativePathname(new URL(request.url).pathname);
  return DYNAMIC_HTML_PATHS.has(pathname) || pathname.startsWith('/s=');
}

// Versioned app scripts, styles, and pages must not silently fall back to cached copies
// from an older release when a single request hits a transient network error.
function isVersionedAppAsset(request) {
  const pathname = toAppRelativePathname(new URL(request.url).pathname);
  return (
    pathname.startsWith('/js/') ||
    pathname.startsWith('/css/') ||
    VERSIONED_APP_ASSETS.has(pathname)
  );
}

// Static non-versioned files (e.g. manifest.json) are cached in APP_SHELL_CACHE.
// Dynamic __ENV__ HTML routes and versioned app assets are always fetched fresh from network
// with offline.html fallback for navigations so releases are never mixed across versions.
function cacheKeyFor(request) {
  if (request.mode !== 'navigate') return request;
  const url = new URL(request.url);
  return url.origin + url.pathname;
}

async function networkFirst(request) {
  const cache = await caches.open(APP_SHELL_CACHE);
  const key = cacheKeyFor(request);
  const skipCache = isDynamicEnvRequest(request) || isVersionedAppAsset(request);

  try {
    const response = await fetch(request);
    if (!skipCache && response && response.ok && response.type === 'basic' && !response.redirected) {
      cache.put(key, response.clone()).catch(() => {});
    }
    return response;
  } catch (error) {
    if (!skipCache) {
      const cached = await cache.match(key);
      if (cached) return cached;
    }
    if (request.mode === 'navigate') {
      return (await cache.match(resolveAppAsset(OFFLINE_URL))) || Response.error();
    }
    return Response.error();
  }
}

// Third-party libraries and images are versioned by APP_SHELL_CACHE (APP_VERSION),
// so serve them pure cache-first instead of re-fetching on every request.
// App scripts and styles go network-first: a cached copy from an older release
// must never be combined with freshly fetched HTML.
function isLongLivedAsset(request) {
  const url = new URL(request.url);
  const pathname = toAppRelativePathname(url.pathname);
  return url.origin === self.location.origin &&
    (pathname.startsWith('/libs/') || pathname.startsWith('/image/'));
}

async function cacheFirst(request) {
  const cache = await caches.open(APP_SHELL_CACHE);
  const cached = await cache.match(request);
  if (cached) {
    return cached;
  }

  try {
    const response = await fetch(request);
    if (response && response.ok && response.type === 'basic' && !response.redirected) {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch (error) {
    return Response.error();
  }
}

async function precacheAppShell() {
  const cache = await caches.open(APP_SHELL_CACHE);
  const shellAssets = APP_SHELL_ASSETS.map(resolveAppAsset);
  try {
    await cache.addAll(shellAssets);
  } catch {
    // A single missing or transiently failing static asset must not block SW installation.
    await Promise.allSettled(shellAssets.map(asset => cache.add(asset)));
  }
}

self.addEventListener('install', event => {
  event.waitUntil(
    precacheAppShell()
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(cacheNames => Promise.all(
        cacheNames
          .filter(cacheName => cacheName.startsWith('libretv-shell-') && cacheName !== APP_SHELL_CACHE)
          .map(cacheName => caches.delete(cacheName))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || isNetworkOnlyRequest(event.request)) {
    return;
  }

  // Third-party requests (posters, CDNs) are not part of the app shell.
  if (new URL(event.request.url).origin !== self.location.origin) {
    return;
  }

  if (event.request.mode === 'navigate' || !isLongLivedAsset(event.request)) {
    event.respondWith(networkFirst(event.request));
    return;
  }

  event.respondWith(cacheFirst(event.request));
});
