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
        banner.setAttribute('role', 'status');
        banner.setAttribute('aria-live', 'polite');
        banner.style.cssText = [
            'position:fixed',
            'right:16px',
            'bottom:16px',
            'z-index:9999',
            'max-width:calc(100vw - 32px)',
            'display:flex',
            'align-items:center',
            'gap:10px',
            'flex-wrap:wrap',
            'padding:10px 14px',
            'border-radius:10px',
            'background:rgba(17,24,39,0.96)',
            'color:#f9fafb',
            'border:1px solid rgba(255,255,255,0.14)',
            'box-shadow:0 10px 25px rgba(0,0,0,0.35)',
            'font-size:13px',
            'line-height:1.4'
        ].join(';');

        const message = document.createElement('span');
        message.textContent = '发现新版本，点击刷新';

        const refreshButton = document.createElement('button');
        refreshButton.type = 'button';
        refreshButton.textContent = '立即刷新';
        refreshButton.style.cssText = [
            'padding:4px 10px',
            'border-radius:6px',
            'border:none',
            'background:#2563eb',
            'color:#ffffff',
            'font-size:12px',
            'cursor:pointer'
        ].join(';');
        refreshButton.addEventListener('click', () => {
            window.location.reload();
        });

        const dismissButton = document.createElement('button');
        dismissButton.type = 'button';
        dismissButton.textContent = '稍后';
        dismissButton.style.cssText = [
            'padding:4px 10px',
            'border-radius:6px',
            'border:1px solid rgba(255,255,255,0.2)',
            'background:transparent',
            'color:#d1d5db',
            'font-size:12px',
            'cursor:pointer'
        ].join(';');
        dismissButton.addEventListener('click', () => {
            banner.remove();
        });

        banner.appendChild(message);
        banner.appendChild(refreshButton);
        banner.appendChild(dismissButton);
        document.body.appendChild(banner);
    }

    window.addEventListener('load', () => {
        navigator.serviceWorker.register('/service-worker.js')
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
