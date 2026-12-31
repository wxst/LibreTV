// Lightweight read-only source ranking/scoring helper for player.html.
// Shares storage keys and scoring math with js/source-health.js without loading
// the full manual diagnostics, daily autopilot, or throughput benchmark engine.
(() => {
    const HISTORY_KEY = 'sourceHealthHistoryV1';
    const BENCHMARK_STORE_KEY = 'sourceBenchmarkV1';

    function readJson(key, fallback) {
        if (typeof window !== 'undefined' && typeof window.SourceUtils?.readJson === 'function') {
            return window.SourceUtils.readJson(key, fallback);
        }
        try {
            const raw = localStorage.getItem(key);
            if (!raw) return fallback;
            const parsed = JSON.parse(raw);
            return parsed ?? fallback;
        } catch {
            return fallback;
        }
    }

    function healthScore(history, id) {
        const recent = (history?.[id] || []).slice(-5);
        if (!recent.length) return 0;
        const ok = recent.filter(item => item.status === 'ok');
        const okRatio = ok.length / recent.length;
        const latency = ok.length ? ok.reduce((sum, item) => sum + (item.latencyMs || 0), 0) / ok.length : 0;
        return okRatio * 10 - Math.min(latency / 1000, 3);
    }

    function speedOf(id, benchmarkResults) {
        const results = benchmarkResults ?? readJson(BENCHMARK_STORE_KEY, {})?.results;
        const result = results?.[id];
        return result?.ok ? Number(result.kbps) || 0 : 0;
    }

    function score(id, caches) {
        const quality = (typeof window !== 'undefined' && window.LibreExperience?.qualityScore?.(id)) || 0;
        const kbps = speedOf(id, caches?.benchmarkResults);
        const speed = kbps > 0 ? Math.min(5, Math.log2(1 + kbps / 128)) : 0;
        const history = caches?.history ?? readJson(HISTORY_KEY, {});
        return healthScore(history, id) + quality + speed;
    }

    function rank(ids) {
        const list = Array.isArray(ids) ? ids : [];
        const caches = {
            history: readJson(HISTORY_KEY, {}),
            benchmarkResults: readJson(BENCHMARK_STORE_KEY, {})?.results || {}
        };
        return [...list].map((id, index) => ({ id, index, value: score(id, caches) }))
            .sort((a, b) => b.value - a.value || a.index - b.index)
            .map(item => item.id);
    }

    window.SourceRanking = {
        HISTORY_KEY,
        BENCHMARK_STORE_KEY,
        healthScore,
        speedOf,
        score,
        rank
    };

    const existing = window.SourceAutopilot || {};
    window.SourceAutopilot = {
        ...existing,
        rank: typeof existing.rank === 'function' ? existing.rank : rank,
        score: typeof existing.score === 'function' ? existing.score : score,
        logic: {
            ...(existing.logic || {}),
            healthScore: typeof existing.logic?.healthScore === 'function' ? existing.logic.healthScore : healthScore
        }
    };
})();
