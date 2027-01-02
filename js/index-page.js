// 页面加载后显示弹窗脚本
document.addEventListener('DOMContentLoaded', function() {
    const isAuthReady = () => {
        if (typeof window.isUiAuthBlocked === 'function') {
            return !window.isUiAuthBlocked();
        }
        return typeof window.isAuthReadyForApp === 'function'
            ? window.isAuthReadyForApp()
            : true;
    };

    const runAfterAuthReady = (callback) => {
        if (typeof window.whenAuthReady === 'function') {
            window.whenAuthReady(callback);
            return;
        }
        let called = false;
        const invoke = () => {
            if (called) return;
            called = true;
            document.removeEventListener('passwordVerified', onVerified);
            document.removeEventListener('authReady', onAuthReady);
            callback();
        };
        const onVerified = () => invoke();
        const onAuthReady = event => {
            if (event?.detail?.allowed) invoke();
        };
        const check = async () => {
            if (typeof window.waitForPasswordReady === 'function') {
                await window.waitForPasswordReady();
            }
            if (isAuthReady()) {
                invoke();
                return;
            }
            document.addEventListener('passwordVerified', onVerified);
            document.addEventListener('authReady', onAuthReady);
        };
        void check();
    };

    // 鉴权完成前不弹出使用声明，避免覆盖登录弹窗；关闭后再通知新手引导/iOS 提示串行展示
    const isDisclaimerVisible = (modal) => {
        if (typeof window.SourceUtils?.isElementVisible === 'function') {
            return window.SourceUtils.isElementVisible(modal);
        }
        if (typeof window.isElementVisible === 'function') {
            return window.isElementVisible(modal);
        }
        return false;
    };

    let disclaimerFlowFinished = false;
    let disclaimerObserver = null;
    const finishDisclaimerFlow = () => {
        if (disclaimerFlowFinished) return;
        disclaimerFlowFinished = true;
        disclaimerObserver?.disconnect?.();
        disclaimerObserver = null;
        window.__disclaimerFlowDone = true;
        document.dispatchEvent?.(new CustomEvent('libretv:disclaimer-done'));
    };
    window.notifyDisclaimerClosed = finishDisclaimerFlow;

    const showDisclaimerIfNeeded = () => {
        let hasSeenDisclaimer = false;
        try { hasSeenDisclaimer = Boolean(localStorage.getItem('hasSeenDisclaimer')); } catch {}
        const disclaimerModal = document.getElementById('disclaimerModal');
        const acceptBtn = document.getElementById('acceptDisclaimerBtn');
        if (hasSeenDisclaimer || !disclaimerModal) {
            finishDisclaimerFlow();
            return;
        }

        disclaimerModal.style.display = 'flex';

        if (typeof MutationObserver === 'function' && !disclaimerObserver) {
            disclaimerObserver = new MutationObserver(() => {
                if (!isDisclaimerVisible(disclaimerModal)) {
                    finishDisclaimerFlow();
                }
            });
            disclaimerObserver.observe(disclaimerModal, {
                attributes: true,
                attributeFilter: ['style', 'class', 'hidden']
            });
        }

        if (acceptBtn && !acceptBtn.dataset.disclaimerBound) {
            acceptBtn.dataset.disclaimerBound = 'true';
            acceptBtn.addEventListener('click', function() {
                try { localStorage.setItem('hasSeenDisclaimer', 'true'); } catch {}
                disclaimerModal.style.display = 'none';
                finishDisclaimerFlow();
            });
        }
    };
    runAfterAuthReady(showDisclaimerIfNeeded);

    // URL搜索参数处理脚本
    const resolveIndexAppPath = relPath => {
        if (typeof window !== 'undefined' && typeof window.SourceUtils?.resolveAppPath === 'function') {
            return window.SourceUtils.resolveAppPath(relPath);
        }
        const rel = String(relPath ?? '').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
        return rel ? `/${rel}` : '/';
    };
    const rawPath = String(window.location.pathname || '');
    const appBase = typeof window !== 'undefined' && typeof window.SourceUtils?.getAppBasePath === 'function'
        ? window.SourceUtils.getAppBasePath(window.location)
        : '/';
    const path = appBase !== '/' && rawPath.startsWith(appBase)
        ? `/${rawPath.slice(appBase.length)}`
        : (appBase !== '/' && `${rawPath}/` === appBase ? '/' : rawPath);

    // 首先检查是否是播放URL格式 (/watch 开头的路径)
    if (path.startsWith('/watch')) {
        // 播放URL，不做额外处理，watch.html会处理重定向
        return;
    }

    const runWhenReady = (keyword, updateHistory) => {
        const searchInput = document.getElementById('searchInput');
        if (searchInput) {
            searchInput.value = keyword;
        }
        if (typeof toggleClearButton === 'function') {
            toggleClearButton();
        }

        const expectedKeyword = String(keyword).trim();
        let cancelled = false;
        const onInputChange = () => {
            if (!searchInput) return;
            if (String(searchInput.value || '').trim() !== expectedKeyword) {
                cancelled = true;
            }
        };
        if (searchInput?.addEventListener) {
            searchInput.addEventListener('input', onInputChange);
        }

        const execute = () => {
            if (searchInput?.removeEventListener) {
                searchInput.removeEventListener('input', onInputChange);
            }
            if (cancelled) return;
            if (searchInput && String(searchInput.value || '').trim() !== expectedKeyword) {
                return;
            }
            if (typeof search === 'function') {
                search({ skipHistory: true });
            }
            updateHistory();
        };

        const isSearchReady = () => {
            const domReady = typeof document === 'undefined' || !document.readyState || document.readyState !== 'loading';
            return domReady && (typeof window.search === 'function' || typeof search === 'function');
        };
        const WAIT_INTERVAL_MS = 20;
        const MAX_WAIT_MS = 3000;
        const startTime = Date.now();
        const waitUntilReady = () => {
            if (cancelled) {
                if (searchInput?.removeEventListener) {
                    searchInput.removeEventListener('input', onInputChange);
                }
                return;
            }
            if (isSearchReady() || Date.now() - startTime >= MAX_WAIT_MS) {
                runAfterAuthReady(execute);
                return;
            }
            setTimeout(waitUntilReady, WAIT_INTERVAL_MS);
        };
        waitUntilReady();
    };
    
    // 检查页面路径中的搜索参数 (格式: /s=keyword)
    const searchPrefix = '/s=';
    
    if (path.startsWith(searchPrefix)) {
        // 提取搜索关键词
        let keyword = '';
        try {
            keyword = decodeURIComponent(path.substring(searchPrefix.length));
        } catch (e) {
            console.warn('解码搜索路径关键词失败:', e);
        }
        if (keyword) {
            runWhenReady(keyword, () => {
                // 更新浏览器历史，不改变URL (保持搜索参数在地址栏)
                try {
                    window.history.replaceState(
                        { search: keyword }, 
                        `搜索: ${keyword} - LibreTV`, 
                        window.location.href
                    );
                } catch (e) {
                    console.error('更新浏览器历史失败:', e);
                }
            });
            return;
        }
    }
    
    // 也检查查询字符串中的搜索参数 (格式: ?s=keyword)
    const urlParams = new URLSearchParams(window.location.search);
    const searchQuery = urlParams.get('s');
    
    if (searchQuery) {
        runWhenReady(searchQuery, () => {
            // 更新URL为规范格式
            try {
                window.history.replaceState(
                    { search: searchQuery }, 
                    `搜索: ${searchQuery} - LibreTV`, 
                    resolveIndexAppPath(`s=${encodeURIComponent(searchQuery)}`)
                );
            } catch (e) {
                console.error('更新浏览器历史失败:', e);
            }
        });
    }
});
