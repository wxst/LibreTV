(function registerLibreTVPWA() {
    if (!('serviceWorker' in navigator)) {
        return;
    }

    const UPDATE_BANNER_ID = 'libretv-sw-update-banner';
    const hadController = Boolean(navigator.serviceWorker.controller);

    function showUpdateBanner() {
        if (typeof document === 'undefined') {
            return;
        }
        if (document.getElementById(UPDATE_BANNER_ID)) {
            return;
        }
        if (!document.body) {
            document.addEventListener('DOMContentLoaded', showUpdateBanner, { once: true });
            return;
        }

        const banner = document.createElement('div');
        banner.id = UPDATE_BANNER_ID;
        banner.className = 'lt-sw-update-banner';
        banner.setAttribute('role', 'status');
        banner.setAttribute('aria-live', 'polite');

        const message = document.createElement('span');
        message.className = 'lt-sw-update-text';
        message.textContent = '发现新版本，点击刷新';

        const refreshButton = document.createElement('button');
        refreshButton.type = 'button';
        refreshButton.className = 'lt-btn lt-btn-primary lt-btn-sm';
        refreshButton.textContent = '立即刷新';
        refreshButton.addEventListener('click', () => {
            window.location.reload();
        });

        const dismissButton = document.createElement('button');
        dismissButton.type = 'button';
        dismissButton.className = 'lt-btn lt-btn-sm lt-sw-update-dismiss';
        dismissButton.textContent = '稍后';
        dismissButton.addEventListener('click', () => {
            banner.remove();
        });

        banner.appendChild(message);
        banner.appendChild(refreshButton);
        banner.appendChild(dismissButton);
        document.body.appendChild(banner);
    }

    function getAppBasePath() {
        if (typeof window !== 'undefined' && typeof window.SourceUtils?.getAppBasePath === 'function') {
            return window.SourceUtils.getAppBasePath();
        }
        try {
            const href = typeof window !== 'undefined' ? window.location?.href : '';
            if (href) {
                let pathname = new URL(href).pathname || '/';
                const searchIdx = pathname.indexOf('/s=');
                if (searchIdx >= 0) return pathname.slice(0, searchIdx + 1) || '/';
                const pageMatch = pathname.match(/^(.*)\/(?:index|player|watch|cast|about|diagnostics|offline)\.html$/i)
                    || pathname.match(/^(.*)\/watch\/?$/i)
                    || pathname.match(/^(.*)\/[^/]+\.html?$/i);
                if (pageMatch) return `${pageMatch[1] || ''}/`;
                if (pathname === '/') return '/';
                return pathname.endsWith('/') ? pathname : `${pathname}/`;
            }
        } catch {
            // ignore
        }
        return '/';
    }

    function rewriteRootLinksForSubpath() {
        if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
        const basePath = getAppBasePath();
        if (basePath === '/') return;
        for (const link of document.querySelectorAll('a[href="/"]')) {
            link.setAttribute?.('href', basePath);
        }
    }

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', rewriteRootLinksForSubpath, { once: true });
        } else {
            rewriteRootLinksForSubpath();
        }
    }

    window.addEventListener('load', () => {
        const swUrl = typeof window !== 'undefined' && typeof window.SourceUtils?.resolveAppPath === 'function'
            ? window.SourceUtils.resolveAppPath('service-worker.js')
            : (typeof window !== 'undefined' && window.location?.href
                ? `${getAppBasePath()}service-worker.js`
                : './service-worker.js');
        navigator.serviceWorker.register(swUrl)
            .catch(error => {
                console.warn('Service Worker 注册失败:', error);
            });
    });

    // Do not reload automatically here. The first install claims the page and
    // fires this event too, and forced reloads interrupt active playback.
    // When updating an already-controlled page, show a dismissible banner so
    // the user chooses when to refresh.
    navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (hadController) {
            console.info('LibreTV 已更新到新版本，点击刷新或下次打开页面时生效');
            showUpdateBanner();
        }
    });
})();
