// 兼容旧版 /watch 书签：立即将参数转发到 player.html，不做人为等待
(function() {
    const currentParams = new URLSearchParams(window.location.search);
    const rawBaseHref = window.location.href || `${window.location.origin}/watch.html`;
    const baseHref = rawBaseHref.replace(/\/watch\/(?=[?#]|$)/i, '/');
    const resolveWatchPath = (relPath = '') => {
        if (typeof window.SourceUtils?.resolveAppPath === 'function') {
            return window.SourceUtils.resolveAppPath(relPath);
        }
        return new URL(relPath || './', baseHref).pathname;
    };
    const appHomePath = resolveWatchPath('');
    const playerUrlObj = new URL(resolveWatchPath('player.html'), window.location.origin);

    // 保留所有原始参数
    currentParams.forEach((value, key) => {
        playerUrlObj.searchParams.set(key, value);
    });

    const referrer = document.referrer;
    const explicitReturn = (currentParams.get('returnUrl') || '').trim() || (currentParams.get('back') || '').trim();
    // 统一规范化为 returnUrl，避免向下游透传冗余或未校验的 back 参数
    playerUrlObj.searchParams.delete('back');

    // 确定返回URL优先级：1. 指定的returnUrl/back参数 2. referrer 3. 首页
    let returnUrl = '';
    if (explicitReturn) {
        // URLSearchParams.get() 已解码一次，仅对双编码前缀做兼容解码（与 player.js 一致）
        if (/^(https?%3A|%2F)/i.test(explicitReturn)) {
            try {
                returnUrl = decodeURIComponent(explicitReturn);
            } catch {
                returnUrl = appHomePath;
            }
        } else {
            returnUrl = explicitReturn;
        }
    } else if (referrer && referrer.trim() !== '') {
        returnUrl = referrer;
    } else {
        returnUrl = appHomePath;
    }

    // 仅允许同源 http/https 返回地址
    try {
        const parsedReturn = new URL(returnUrl, window.location.origin);
        if (parsedReturn.origin !== window.location.origin || !['http:', 'https:'].includes(parsedReturn.protocol)) {
            returnUrl = appHomePath;
        } else {
            returnUrl = parsedReturn.toString();
        }
    } catch {
        returnUrl = appHomePath;
    }

    playerUrlObj.searchParams.set('returnUrl', returnUrl);

    try {
        localStorage.setItem('lastPageUrl', returnUrl);
        if (returnUrl.includes('/s=') || returnUrl.includes('?s=')) {
            localStorage.setItem('cameFromSearch', 'true');
            localStorage.setItem('searchPageUrl', returnUrl);
        }
    } catch {
        // 忽略存储不可用错误
    }

    const finalPlayerUrl = playerUrlObj.toString();

    const metaRefresh = document.querySelector('meta[http-equiv="refresh"]');
    if (metaRefresh) {
        metaRefresh.content = `0; url=${finalPlayerUrl}`;
    }

    const updateManualRedirect = () => {
        const manualLink = typeof document.getElementById === 'function'
            ? document.getElementById('manual-redirect')
            : null;
        if (manualLink) manualLink.href = finalPlayerUrl;
    };
    if (document.readyState === 'loading') {
        document.addEventListener?.('DOMContentLoaded', updateManualRedirect, { once: true });
    } else {
        updateManualRedirect();
    }

    window.location.replace(finalPlayerUrl);
})();
