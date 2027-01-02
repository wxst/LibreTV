function resolveDiagAppPath(relPath) {
    if (typeof window !== 'undefined' && typeof window.SourceUtils?.resolveAppPath === 'function') {
        return window.SourceUtils.resolveAppPath(relPath);
    }
    const rel = String(relPath ?? '').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    return rel ? `/${rel}` : '/';
}

let lastDiagnosticsSnapshot = null;

function setDiagnosticStatus(id, label, state, detail) {
    const el = document.getElementById(id);
    if (!el) return;
    el.className = `diagnostic-item diagnostic-${state}`;
    el.innerHTML = `
        <div class="diagnostic-title">${label}</div>
        <div class="diagnostic-detail">${escapeHtmlAttr(detail)}</div>
    `;
}

async function getPasswordDiagnostic() {
    let status = null;
    try {
        if (typeof window.checkSession === 'function') {
            status = await window.checkSession();
        } else {
            const response = await fetch(resolveDiagAppPath('api/auth/status'), {
                method: 'GET',
                credentials: 'same-origin',
                cache: 'no-store'
            });
            if (response.ok) {
                status = await response.json();
            }
        }
    } catch {
        status = null;
    }

    const hasPassword = typeof status?.configured === 'boolean' && !status?.error
        ? status.configured
        : Boolean(window.isPasswordProtected?.());
    const verified = typeof status?.authenticated === 'boolean' && !status?.error
        ? status.authenticated
        : Boolean(window.isPasswordVerified?.());
    if (hasPassword && verified) return { state: 'ok', configured: true, authenticated: true, detail: '已配置，当前会话已验证' };
    if (hasPassword) return { state: 'warn', configured: true, authenticated: false, detail: '已配置，当前浏览器尚未验证' };
    return { state: 'fail', configured: false, authenticated: false, detail: '未检测到 PASSWORD 或 PASSWORD_HASH 配置' };
}

function buildDiagVodUrl(baseUrl, params) {
    if (typeof window !== 'undefined' && typeof window.SourceUtils?.buildVodApiUrl === 'function') {
        return window.SourceUtils.buildVodApiUrl(baseUrl, params);
    }
    const rawBase = String(baseUrl || '').trim();
    if (!rawBase) return '';
    try {
        const parsed = new URL(rawBase);
        for (const [key, value] of Object.entries(params || {})) {
            if (value !== undefined && value !== null) parsed.searchParams.set(key, String(value));
        }
        return parsed.toString();
    } catch {
        const sep = rawBase.includes('?') ? (/[?&]$/.test(rawBase) ? '' : '&') : '?';
        const qs = Object.entries(params || {}).filter(([, value]) => value !== undefined && value !== null).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`).join('&');
        return `${rawBase}${sep}${qs}`;
    }
}

function resolveProxyProbeTarget() {
    let customProbe = '';
    try {
        customProbe = new URLSearchParams(window.location?.search || '').get('probeUrl') || '';
    } catch {
        customProbe = '';
    }
    const configuredProbe = String(customProbe || window.DIAGNOSTICS_PROXY_PROBE_URL || '').trim();
    if (/^https?:\/\/.+/i.test(configuredProbe)) {
        try {
            const parsed = new URL(configuredProbe);
            return { url: parsed.toString(), label: parsed.hostname };
        } catch {
            // 忽略无效自定义探测地址
        }
    }

    const selected = typeof window.SourceUtils?.getSelectedSourceIds === 'function'
        ? window.SourceUtils.getSelectedSourceIds()
        : (Array.isArray(window.DEFAULT_SELECTED_APIS) ? window.DEFAULT_SELECTED_APIS : []);
    const candidateIds = [...new Set([...selected, ...Object.keys(window.API_SITES || {})])];
    for (const id of candidateIds) {
        if (!id) continue;
        if (String(id).startsWith('custom_')) {
            const customApi = window.getCustomApiInfo?.(String(id).slice(7));
            if (customApi && /^https?:\/\/.+/i.test(customApi.url || '')) {
                return {
                    url: buildDiagVodUrl(customApi.url, { ac: 'videolist', pg: 1 }),
                    label: customApi.name || '自定义源'
                };
            }
            continue;
        }
        const site = window.API_SITES?.[id];
        if (site?.api && /^https?:\/\/.+/i.test(site.api)) {
            return {
                url: buildDiagVodUrl(site.api, { ac: 'videolist', pg: 1 }),
                label: site.name || id
            };
        }
    }
    return null;
}

let activeProxyController = null;

async function readProxyResponseHead(response, maxBytes = 4096) {
    if (response?.body?.getReader) {
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        try {
            while (total < maxBytes) {
                const { value, done } = await reader.read();
                if (done) break;
                if (!value?.length) continue;
                const slice = value.subarray(0, maxBytes - total);
                chunks.push(slice);
                total += slice.length;
            }
        } finally {
            await reader.cancel().catch(() => {});
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.length;
        }
        return { text: new TextDecoder().decode(merged), truncated: total >= maxBytes };
    }
    if (typeof response?.text === 'function') {
        const raw = String(await response.text());
        return { text: raw.slice(0, maxBytes), truncated: raw.length > maxBytes };
    }
    return { text: '', truncated: false };
}

async function getProxyDiagnostic(authReady = true) {
    if (!authReady) {
        return { state: 'warn', detail: '请先完成密码配置与会话验证后再检测代理' };
    }
    const probe = resolveProxyProbeTarget();
    if (!probe) {
        return { state: 'warn', detail: '未找到可用于探测的活动数据源，可通过 ?probeUrl= 指定或点击“检测源”' };
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (controller) activeProxyController = controller;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 8000) : null;
    try {
        const target = resolveDiagAppPath('proxy/') + encodeURIComponent(probe.url);
        const response = await fetch(target, {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { Accept: 'application/json, text/plain, */*' },
            ...(controller ? { signal: controller.signal } : {})
        });
        if (response.ok) {
            const contentType = response.headers?.get?.('Content-Type') || '';
            const { text, truncated } = await readProxyResponseHead(response, 4096);
            const head = text.replace(/^\uFEFF?\s*/, '');
            if (/text\/html/i.test(contentType) || /^(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i.test(head)) {
                return { state: 'warn', detail: `代理探测 ${probe.label} 返回了 HTML 页面（可能是错误页或校验页）` };
            }
            if (!head) {
                return { state: 'warn', detail: `代理探测 ${probe.label} 返回空响应` };
            }
            if (truncated) {
                if (!head.startsWith('{') || !/"list"\s*:/.test(head)) {
                    return { state: 'warn', detail: `代理探测 ${probe.label} 未返回有效的 JSON 列表` };
                }
            } else {
                let parsed;
                try {
                    parsed = JSON.parse(head);
                } catch {
                    return { state: 'warn', detail: `代理探测 ${probe.label} 返回非 JSON 内容` };
                }
                if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.list)) {
                    return { state: 'warn', detail: `代理探测 ${probe.label} 未返回有效的 list 数据` };
                }
            }
            return { state: 'ok', httpStatus: response.status, label: probe.label, detail: `代理可访问（${probe.label}），HTTP ${response.status}` };
        }
        await response.body?.cancel?.().catch(() => {});
        if (response.status === 401) {
            window.handleAuthExpired?.();
            return { state: 'warn', httpStatus: 401, label: probe.label, detail: '代理返回 HTTP 401（请先登录验证会话）' };
        }
        return { state: 'warn', httpStatus: response.status, label: probe.label, detail: `代理探测 ${probe.label} 返回 HTTP ${response.status}` };
    } catch (error) {
        const message = error?.name === 'AbortError' ? '代理探测超时' : (error?.message || '代理请求失败');
        return { state: 'fail', detail: message };
    } finally {
        if (timeoutId !== null) clearTimeout(timeoutId);
        if (controller && activeProxyController === controller) activeProxyController = null;
    }
}

async function getPwaDiagnostic() {
    const hasServiceWorker = 'serviceWorker' in navigator;
    const controlled = Boolean(navigator.serviceWorker?.controller);
    let manifestOk = false;
    try {
        const response = await fetch(resolveDiagAppPath('manifest.json'), { cache: 'no-store' });
        manifestOk = response.ok;
    } catch {
        manifestOk = false;
    }

    if (hasServiceWorker && controlled && manifestOk) return { state: 'ok', detail: 'PWA 已由 service worker 控制' };
    if (hasServiceWorker && manifestOk) return { state: 'warn', detail: 'PWA 元数据正常，service worker 下次打开后生效' };
    return { state: 'fail', detail: '当前浏览器或 manifest 不满足 PWA 条件' };
}

function getSourceDiagnostic() {
    const report = window.loadSourceHealthReport?.();
    if (!report?.summary) {
        return { state: 'warn', detail: '尚未生成源健康报告' };
    }
    const state = report.summary.failed > 0 ? 'warn' : 'ok';
    return {
        state,
        detail: `${report.summary.successRate}% 成功，${report.summary.ok}/${report.summary.total} 个源完全可用`
    };
}

let activeDiagnosticsPromise = null;
let lastDiagnosticsAuthKey = null;
let pendingDiagnostics = false;
let pendingForce = false;
let pendingFromEvent = null;
let refreshSeq = 0;

async function runDiagnosticsPass(options, seq) {
    const force = Boolean(options?.force);
    if (typeof window.waitForPasswordReady === 'function') {
        await window.waitForPasswordReady();
    }

    const password = await getPasswordDiagnostic();
    if (seq !== refreshSeq) return;
    const authKey = `${password.state}:${password.detail}`;
    if (!force && options?.fromEvent === 'passwordVerified' && lastDiagnosticsAuthKey === authKey) {
        return;
    }
    setDiagnosticStatus('password-status', '密码保护', password.state, password.detail);

    const proxy = await getProxyDiagnostic(password.state === 'ok');
    if (seq !== refreshSeq) return;
    setDiagnosticStatus('proxy-status', '代理状态', proxy.state, proxy.detail);

    const pwa = await getPwaDiagnostic();
    if (seq !== refreshSeq) return;
    setDiagnosticStatus('pwa-status', 'PWA 状态', pwa.state, pwa.detail);

    const source = getSourceDiagnostic();
    setDiagnosticStatus('source-status', '源健康', source.state, source.detail);
    const report = window.loadSourceHealthReport?.();
    const summary = report?.summary || null;
    lastDiagnosticsSnapshot = {
        checkedAt: new Date().toISOString(),
        version: String(window.SITE_CONFIG?.version || (typeof SITE_CONFIG !== 'undefined' ? SITE_CONFIG.version : '') || 'unknown'),
        auth: {
            state: password.state,
            configured: Boolean(password.configured),
            authenticated: Boolean(password.authenticated)
        },
        proxy: {
            state: proxy.state,
            status: Number.isInteger(proxy.httpStatus) ? proxy.httpStatus : null
        },
        pwa: {
            state: pwa.state
        },
        sources: summary ? {
            ok: Number(summary.ok) || 0,
            failed: Number(summary.failed) || 0,
            total: Number(summary.total) || 0,
            successRate: Number(summary.successRate) || 0
        } : null
    };
    lastDiagnosticsAuthKey = authKey;
    window.renderSourceHealthSummary?.();
}

function renderDiagnostics(options = {}) {
    const force = Boolean(options?.force);
    const fromEvent = options?.fromEvent || null;
    if (activeDiagnosticsPromise) {
        pendingDiagnostics = true;
        pendingForce = pendingForce || force;
        if (force) {
            pendingFromEvent = fromEvent;
        } else if (fromEvent === 'passwordVerified' || !pendingFromEvent) {
            pendingFromEvent = fromEvent;
        }
        refreshSeq++;
        activeProxyController?.abort();
        return activeDiagnosticsPromise;
    }

    activeDiagnosticsPromise = (async () => {
        let nextOptions = { force, fromEvent };
        for (;;) {
            pendingDiagnostics = false;
            pendingForce = false;
            pendingFromEvent = null;
            const seq = ++refreshSeq;
            await runDiagnosticsPass(nextOptions, seq);
            if (!pendingDiagnostics) break;
            nextOptions = { force: pendingForce, fromEvent: pendingFromEvent };
        }
    })().finally(() => {
        activeDiagnosticsPromise = null;
    });

    return activeDiagnosticsPromise;
}

function sanitizeSummaryLabel(value) {
    return String(value ?? '')
        .replace(/https?:\/\/\S+/gi, '[redacted-url]')
        .replace(/(?:token|password|cookie|key|auth)=[^&\s]+/gi, '[redacted]')
        .slice(0, 64);
}

function buildDiagnosticsSummary() {
    const snap = lastDiagnosticsSnapshot;
    const version = sanitizeSummaryLabel(snap?.version || window.SITE_CONFIG?.version || 'unknown');
    const lines = [
        `LibreTV 脱敏诊断摘要`,
        `版本: ${version}`,
        `时间: ${snap?.checkedAt || '尚未完成检测'}`
    ];
    if (snap?.auth) {
        lines.push(`认证状态: ${snap.auth.state}（已配置=${snap.auth.configured ? '是' : '否'}，已验证=${snap.auth.authenticated ? '是' : '否'}）`);
    } else {
        lines.push(`认证状态: 未知`);
    }
    if (snap?.proxy) {
        const httpPart = snap.proxy.status ? ` (HTTP ${snap.proxy.status})` : '';
        lines.push(`代理状态: ${snap.proxy.state}${httpPart}`);
    } else {
        lines.push(`代理状态: 未知`);
    }
    lines.push(`PWA 状态: ${snap?.pwa?.state || '未知'}`);
    if (snap?.sources) {
        lines.push(`源健康: ${snap.sources.ok}/${snap.sources.total} 可用，失败 ${snap.sources.failed}，成功率 ${snap.sources.successRate}%`);
    } else {
        lines.push(`源健康: 尚未检测`);
    }
    return lines.join('\n');
}

async function copyDiagnosticsSummary() {
    const summary = buildDiagnosticsSummary();
    const btn = document.getElementById('copyDiagnosticsSummaryBtn');
    const restoreLabel = () => {
        if (btn && btn.dataset?.originalLabel) {
            btn.textContent = btn.dataset.originalLabel;
        }
    };
    if (btn && !btn.dataset?.originalLabel) {
        if (!btn.dataset) btn.dataset = {};
        btn.dataset.originalLabel = btn.textContent || '复制脱敏诊断摘要';
    }
    let copied = false;
    try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(summary);
            copied = true;
        }
    } catch {
        copied = false;
    }
    if (copied) {
        if (btn) {
            btn.textContent = '已复制';
            setTimeout(restoreLabel, 2000);
        }
        window.showToast?.('已复制脱敏诊断摘要', 'success');
        return { ok: true, method: 'clipboard', summary };
    }
    if (typeof window.prompt === 'function') {
        window.prompt('请手动复制脱敏诊断摘要：', summary);
        window.showToast?.('请手动复制弹出的诊断摘要', 'info');
        return { ok: false, method: 'prompt', summary };
    }
    window.showToast?.('当前环境不支持自动复制', 'warning');
    return { ok: false, method: 'unavailable', summary };
}

async function runDiagnosticsSourceHealth() {
    await window.runSourceHealthCheck?.();
    await renderDiagnostics({ force: true });
}

document.addEventListener('DOMContentLoaded', () => renderDiagnostics({ fromEvent: 'DOMContentLoaded' }));
document.addEventListener('passwordVerified', () => renderDiagnostics({ fromEvent: 'passwordVerified' }));

window.renderDiagnostics = renderDiagnostics;
window.runDiagnosticsSourceHealth = runDiagnosticsSourceHealth;
window.buildDiagnosticsSummary = buildDiagnosticsSummary;
window.copyDiagnosticsSummary = copyDiagnosticsSummary;
