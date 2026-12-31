const FIRST_RUN_GUIDE_KEY = 'firstRunGuideSeen';
const FIRST_RUN_GUIDE_VERSION = '20260511-maintenance';
const FIRST_RUN_GUIDE_DELAY_MS = 80;

function hasSeenFirstRunGuide() {
    try {
        return localStorage.getItem(FIRST_RUN_GUIDE_KEY) === FIRST_RUN_GUIDE_VERSION;
    } catch {
        return false;
    }
}

function isOnboardingModalVisible(modal) {
    if (typeof window.isElementVisible === 'function') {
        return window.isElementVisible(modal);
    }
    if (!modal || modal.hidden) return false;
    const inlineDisplay = modal.style?.display;
    if (inlineDisplay === 'none') return false;
    if (inlineDisplay) return true;
    return !modal.classList?.contains?.('hidden');
}

function isDisclaimerPendingForGuide() {
    const disclaimer = document.getElementById('disclaimerModal');
    if (!disclaimer || window.__disclaimerFlowDone) return false;
    let hasSeenDisclaimer = false;
    try { hasSeenDisclaimer = Boolean(localStorage.getItem('hasSeenDisclaimer')); } catch {}
    return !hasSeenDisclaimer || isOnboardingModalVisible(disclaimer);
}

function finishFirstRunGuideFlow() {
    if (window.__firstRunGuideFlowDone) return;
    window.__firstRunGuideFlowDone = true;
    document.dispatchEvent?.(new CustomEvent('libretv:first-run-guide-done'));
}

function showFirstRunGuide(force = false) {
    if (!force && hasSeenFirstRunGuide()) {
        finishFirstRunGuideFlow();
        return;
    }

    let modal = document.getElementById('firstRunGuideModal');
    if (modal) {
        modal.remove();
    }

    modal = document.createElement('div');
    modal.id = 'firstRunGuideModal';
    modal.className = 'modal-overlay first-run-guide show';
    modal.innerHTML = `
        <div class="modal-content first-run-guide-content">
            <div class="modal-header">
                <h3 class="modal-title">首次使用</h3>
                <button class="modal-close" type="button" aria-label="关闭" onclick="dismissFirstRunGuide()">&times;</button>
            </div>
            <div class="modal-body first-run-guide-body">
                <div class="first-run-step">
                    <strong>PASSWORD</strong>
                    <span>部署时设置 PASSWORD 或 PASSWORD_HASH，避免实例公开暴露。</span>
                </div>
                <div class="first-run-step">
                    <strong>数据源</strong>
                    <span>源健康检查会覆盖全部内置源和自定义源，自定义源可通过导出配置备份。</span>
                </div>
                <div class="first-run-step">
                    <strong>PWA</strong>
                    <span>浏览器地址栏出现安装入口后可安装为独立窗口。</span>
                </div>
                <div class="first-run-step">
                    <strong>导出配置</strong>
                    <span>迁移设备或重装前先导出配置，导入时会校验和迁移。</span>
                </div>
            </div>
            <div class="first-run-actions">
                <button type="button" onclick="window.location.href='diagnostics.html'">打开诊断页</button>
                <button type="button" onclick="dismissFirstRunGuide()">知道了</button>
            </div>
        </div>`;

    document.body.appendChild(modal);
}

function dismissFirstRunGuide() {
    try {
        localStorage.setItem(FIRST_RUN_GUIDE_KEY, FIRST_RUN_GUIDE_VERSION);
    } catch { /* storage blocked */ }
    const modal = document.getElementById('firstRunGuideModal');
    if (modal) {
        modal.remove();
    }
    window.__firstRunGuideFlowDone = true;
    document.dispatchEvent?.(new CustomEvent('libretv:first-run-guide-done'));
}

let firstRunGuideScheduled = false;
let waitingForDisclaimer = false;

function isOnboardingAuthBlocked() {
    if (typeof window.isAuthReady === 'function') {
        return !window.isAuthReady();
    }
    if (typeof window.isAuthReadyForApp === 'function') {
        return !window.isAuthReadyForApp();
    }
    return Boolean(
        (typeof window.isPasswordRequired === 'function' && window.isPasswordRequired())
        || (typeof window.isPasswordProtected === 'function' && window.isPasswordProtected()
            && !(typeof window.isPasswordVerified === 'function' && window.isPasswordVerified()))
    );
}

function scheduleFirstRunGuide() {
    if (firstRunGuideScheduled || isOnboardingAuthBlocked()) return;
    if (isDisclaimerPendingForGuide()) {
        if (!waitingForDisclaimer) {
            waitingForDisclaimer = true;
            const onDisclaimerDone = () => {
                waitingForDisclaimer = false;
                document.removeEventListener('libretv:disclaimer-done', onDisclaimerDone);
                scheduleFirstRunGuide();
            };
            document.addEventListener('libretv:disclaimer-done', onDisclaimerDone);
        }
        return;
    }
    firstRunGuideScheduled = true;
    if (hasSeenFirstRunGuide()) {
        finishFirstRunGuideFlow();
        return;
    }
    window.setTimeout(() => {
        if (!isOnboardingAuthBlocked() && !isDisclaimerPendingForGuide()) {
            showFirstRunGuide(false);
        }
    }, FIRST_RUN_GUIDE_DELAY_MS);
}

document.addEventListener('DOMContentLoaded', () => {
    if (typeof window.whenAuthReady === 'function') {
        window.whenAuthReady(scheduleFirstRunGuide);
        return;
    }
    const startAfterAuth = async () => {
        if (typeof window.waitForPasswordReady === 'function') {
            await window.waitForPasswordReady();
        }
        if (isOnboardingAuthBlocked()) {
            const onVerified = () => {
                document.removeEventListener('passwordVerified', onVerified);
                document.removeEventListener('authReady', onAuthReady);
                scheduleFirstRunGuide();
            };
            const onAuthReady = event => {
                if (event?.detail?.allowed) {
                    onVerified();
                }
            };
            document.addEventListener('passwordVerified', onVerified);
            document.addEventListener('authReady', onAuthReady);
            return;
        }
        scheduleFirstRunGuide();
    };
    void startAfterAuth();
});

window.FIRST_RUN_GUIDE_KEY = FIRST_RUN_GUIDE_KEY;
window.FIRST_RUN_GUIDE_VERSION = FIRST_RUN_GUIDE_VERSION;
window.showFirstRunGuide = showFirstRunGuide;
window.dismissFirstRunGuide = dismissFirstRunGuide;
