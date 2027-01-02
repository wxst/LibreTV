(function () {
    const HEAD_PROBE_TIMEOUT_MS = 5000;
    const OVERLAY_FADE_DELAY_MS = 3000;
    let castHls = null;
    let castRetryTimer = null;
    let castOverlayTimer = null;
    let castMetadataCleanup = null;
    let castSourceCleanup = null;
    let castSourceGeneration = 0;

    function getCastParam(name) {
        return new URLSearchParams(window.location.search).get(name) || '';
    }

    function clearCastOverlayTimer() {
        if (castOverlayTimer !== null) {
            clearTimeout(castOverlayTimer);
            castOverlayTimer = null;
        }
    }

    function setCastOverlayFaded(faded) {
        const status = document.getElementById('castStatus');
        const title = document.getElementById('castTitle');
        status?.classList?.toggle('is-faded', Boolean(faded));
        title?.classList?.toggle('is-faded', Boolean(faded));
    }

    function showCastOverlay() {
        clearCastOverlayTimer();
        setCastOverlayFaded(false);
    }

    function scheduleCastOverlayFade(video) {
        clearCastOverlayTimer();
        if (!video || video.paused || video.ended) return;
        castOverlayTimer = setTimeout(() => {
            castOverlayTimer = null;
            if (video && !video.paused && !video.ended) {
                setCastOverlayFaded(true);
            }
        }, OVERLAY_FADE_DELAY_MS);
    }

    function setCastStatus(message, { keepVisible = true } = {}) {
        const status = document.getElementById('castStatus');
        if (status) status.textContent = message;
        if (keepVisible) showCastOverlay();
    }

    function getCastOrigin() {
        const raw = (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null')
            ? window.location.origin
            : '';
        if (!raw) return '';
        try {
            const parsed = new URL(raw);
            return (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.origin : '';
        } catch {
            return '';
        }
    }

    function isSameOriginAuthUrl(rawUrl) {
        const origin = getCastOrigin();
        if (typeof window !== 'undefined' && typeof window.SourceUtils?.isSameOriginAuthUrl === 'function') {
            return window.SourceUtils.isSameOriginAuthUrl(rawUrl, origin);
        }
        const value = String(rawUrl || '').trim();
        if (!value || !origin) return false;
        try {
            const parsed = new URL(value, origin);
            if (parsed.origin !== origin || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return false;
            return parsed.pathname.startsWith('/proxy/') || parsed.pathname === '/proxy'
                || parsed.pathname.startsWith('/api/') || parsed.pathname === '/api';
        } catch {
            return false;
        }
    }

    function clampCastPosition(position, duration) {
        const numericPosition = Number(position || 0);
        if (!Number.isFinite(numericPosition) || numericPosition <= 0) return 0;

        const numericDuration = Number(duration || 0);
        if (!Number.isFinite(numericDuration) || numericDuration <= 0) return numericPosition;

        return Math.min(numericPosition, Math.max(0, numericDuration - 2));
    }

    function cleanupCastSource() {
        castSourceGeneration += 1;
        clearCastOverlayTimer();
        setCastOverlayFaded(false);
        if (castRetryTimer !== null) {
            clearTimeout(castRetryTimer);
            castRetryTimer = null;
        }
        if (castMetadataCleanup) {
            castMetadataCleanup();
            castMetadataCleanup = null;
        }
        if (castSourceCleanup) {
            castSourceCleanup();
            castSourceCleanup = null;
        }
        if (castHls && castHls.destroy) {
            try {
                castHls.destroy();
            } catch (e) {
            }
        }
        castHls = null;
    }

    function destroyCastHls() {
        cleanupCastSource();
    }

    function createCastRecovery() {
        if (typeof window.PlayerEnhancements?.createPlaybackRecovery === 'function') {
            return window.PlayerEnhancements.createPlaybackRecovery({ maxNetworkRetries: 2, maxMediaRecoveries: 2 });
        }
        let network = 0;
        let media = 0;
        return {
            next(type) {
                if (type === 'networkError') {
                    if (network >= 2) return { action: 'giveUp' };
                    return { action: 'startLoad', delay: 1000 * 2 ** network++ };
                }
                if (type === 'mediaError') {
                    if (media >= 2) return { action: 'giveUp' };
                    return { action: media++ === 0 ? 'recoverMedia' : 'swapAudioCodec', delay: 0 };
                }
                return { action: 'giveUp' };
            },
            progress() {
                network = 0;
            }
        };
    }

    const parseProxyPath = url => window.PlayerUrlUtils.parseProxyUrl(url);
    const isM3u8Url = url => window.PlayerUrlUtils.isM3u8Url(url);

    function validateCastStreamUrl(raw) {
        const text = String(raw || '').trim();
        if (!text) return '';
        try {
            if (text.startsWith('/') && !text.startsWith('//')) {
                const parsed = new URL(text, window.location.origin);
                return parsed.origin === window.location.origin && parsed.pathname.startsWith('/proxy/') ? parsed.href : '';
            }
            if (!/^https?:\/\//i.test(text)) return '';
            const parsed = new URL(text);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
            return parsed.href;
        } catch {
            return '';
        }
    }

    function restoreCastPosition(video, requestedPosition) {
        const position = clampCastPosition(requestedPosition, video.duration);
        if (position <= 0) return;

        try {
            video.currentTime = position;
        } catch (e) {
        }
    }

    function shouldMuteAfterCastPlayRejection(error) {
        if (typeof window.PlayerEnhancements?.shouldMuteAfterPlayRejection === 'function') {
            return window.PlayerEnhancements.shouldMuteAfterPlayRejection(error);
        }
        return error?.name === 'NotAllowedError';
    }

    function tryStartCastPlayback(video, generation) {
        const isCurrent = () => generation === undefined || castSourceGeneration === generation;
        const promise = video.play();
        if (!promise || typeof promise.catch !== 'function') return;

        promise
            .then(() => {
                if (isCurrent()) {
                    setCastStatus('正在投屏播放', { keepVisible: false });
                    scheduleCastOverlayFade(video);
                }
            })
            .catch(error => {
                if (!isCurrent()) return;
                if (!shouldMuteAfterCastPlayRejection(error)) {
                    if (error?.name !== 'AbortError') {
                        setCastStatus('投屏页面已打开，请在播放设备上点击播放');
                    }
                    return;
                }
                video.muted = true;
                video.play()
                    .then(() => {
                        if (isCurrent()) {
                            setCastStatus('已静音投屏播放，可在电视端或浏览器恢复声音', { keepVisible: false });
                            scheduleCastOverlayFade(video);
                        }
                    })
                    .catch(() => {
                        if (isCurrent()) setCastStatus('投屏页面已打开，请在播放设备上点击播放');
                    });
            });
    }

    function attachCastSource(video, url, requestedPosition) {
        cleanupCastSource();
        const generation = castSourceGeneration;
        const isCurrent = () => castSourceGeneration === generation;
        const playbackStatusText = () => (video.muted
            ? '已静音投屏播放，可在电视端或浏览器恢复声音'
            : '正在投屏播放');
        const bindOverlayListeners = () => {
            const onPlayingOverlay = () => {
                if (!isCurrent()) return;
                setCastStatus(playbackStatusText());
                scheduleCastOverlayFade(video);
            };
            const onVolumeChange = () => {
                if (!isCurrent()) return;
                if (!video.paused && !video.ended) {
                    setCastStatus(playbackStatusText());
                    scheduleCastOverlayFade(video);
                }
            };
            const onHoldOverlay = () => {
                if (!isCurrent()) return;
                showCastOverlay();
            };
            video.addEventListener('playing', onPlayingOverlay);
            video.addEventListener('volumechange', onVolumeChange);
            video.addEventListener('pause', onHoldOverlay);
            video.addEventListener('waiting', onHoldOverlay);
            video.addEventListener('ended', onHoldOverlay);
            return () => {
                video.removeEventListener?.('playing', onPlayingOverlay);
                video.removeEventListener?.('volumechange', onVolumeChange);
                video.removeEventListener?.('pause', onHoldOverlay);
                video.removeEventListener?.('waiting', onHoldOverlay);
                video.removeEventListener?.('ended', onHoldOverlay);
            };
        };

        if (isM3u8Url(url) && typeof Hls !== 'undefined' && Hls.isSupported()) {
            const hls = new Hls({
                enableWorker: true,
                lowLatencyMode: false,
                backBufferLength: 60,
                maxBufferLength: 60,
                maxMaxBufferLength: 120
            });
            castHls = hls;
            const recovery = createCastRecovery();
            let positionRestored = false;
            castSourceCleanup = bindOverlayListeners();

            const applyInitialSeek = (markDoneOnFallback = false) => {
                if (positionRestored || !isCurrent() || castHls !== hls) return;
                const target = clampCastPosition(requestedPosition, video.duration);
                if (target <= 0) {
                    positionRestored = true;
                    if (castMetadataCleanup) {
                        castMetadataCleanup();
                        castMetadataCleanup = null;
                    }
                    return;
                }
                restoreCastPosition(video, requestedPosition);
                const applied = Number(video.currentTime || 0);
                if (markDoneOnFallback || Math.abs(applied - target) <= 2) {
                    positionRestored = true;
                    if (castMetadataCleanup) {
                        castMetadataCleanup();
                        castMetadataCleanup = null;
                    }
                }
            };

            const ensureSeekAfterMetadata = () => {
                if (positionRestored || !isCurrent() || castHls !== hls) return;
                if (Number(video.readyState || 0) >= 1) {
                    applyInitialSeek(false);
                    if (positionRestored) return;
                }
                if (castMetadataCleanup) return;
                const onLoadedMetadata = () => applyInitialSeek(false);
                const onCanPlay = () => applyInitialSeek(true);
                video.addEventListener('loadedmetadata', onLoadedMetadata);
                video.addEventListener('canplay', onCanPlay);
                castMetadataCleanup = () => {
                    video.removeEventListener?.('loadedmetadata', onLoadedMetadata);
                    video.removeEventListener?.('canplay', onCanPlay);
                };
            };

            ensureSeekAfterMetadata();
            hls.loadSource(url);
            hls.attachMedia(video);
            if (Hls.Events?.FRAG_LOADED) {
                hls.on(Hls.Events.FRAG_LOADED, () => {
                    if (isCurrent() && castHls === hls) recovery.progress();
                });
            }
            hls.on(Hls.Events.MANIFEST_PARSED, () => {
                if (!isCurrent() || castHls !== hls) return;
                ensureSeekAfterMetadata();
                tryStartCastPlayback(video, generation);
            });
            hls.on(Hls.Events.ERROR, (event, data) => {
                if (!isCurrent() || castHls !== hls) return;
                const statusCode = data?.response?.code;
                if (statusCode === 401) {
                    const failedUrl = data?.context?.url || data?.networkDetails?.responseURL || data?.frag?.url || url;
                    if (isSameOriginAuthUrl(failedUrl)) {
                        if (castRetryTimer !== null) {
                            clearTimeout(castRetryTimer);
                            castRetryTimer = null;
                        }
                        hls.stopLoad?.();
                        setCastStatus('投屏访问需要登录验证，请先在主页面重新登录后重试');
                        return;
                    }
                    if (!data?.fatal) return;
                    setCastStatus('投屏播放失败，请返回原页面更换资源');
                    return;
                }
                if (!data?.fatal) return;

                if (data.type === Hls.ErrorTypes?.NETWORK_ERROR && (statusCode === 403 || statusCode === 404)) {
                    setCastStatus('投屏播放失败，请返回原页面更换资源');
                    return;
                }
                const recoveryType = data.type === Hls.ErrorTypes?.NETWORK_ERROR
                    ? 'networkError'
                    : data.type === Hls.ErrorTypes?.MEDIA_ERROR
                        ? 'mediaError'
                        : data.type;
                const step = recovery.next(recoveryType);
                if (step.action === 'startLoad') {
                    setCastStatus('网络波动，正在尝试恢复投屏...');
                    if (castRetryTimer !== null) clearTimeout(castRetryTimer);
                    castRetryTimer = setTimeout(() => {
                        castRetryTimer = null;
                        if (isCurrent() && castHls === hls) hls.startLoad?.();
                    }, step.delay);
                } else if (step.action === 'recoverMedia') {
                    setCastStatus('解码异常，正在尝试恢复投屏...');
                    hls.recoverMediaError?.();
                } else if (step.action === 'swapAudioCodec') {
                    setCastStatus('解码异常，正在切换音频编码恢复投屏...');
                    hls.swapAudioCodec?.();
                    hls.recoverMediaError?.();
                } else {
                    setCastStatus('投屏播放失败，请返回原页面更换资源');
                }
            });
            return;
        }

        const recovery = createCastRecovery();
        let positionRestored = false;
        let playingConfirmed = false;
        let progressBaseline = null;
        let progressResetDone = false;
        let resumePosition = Number.isFinite(requestedPosition) && requestedPosition > 0 ? requestedPosition : 0;
        let abortHeadProbe = null;

        const resetProgressTracking = () => {
            playingConfirmed = false;
            progressBaseline = null;
            progressResetDone = false;
        };

        const captureResumePosition = () => {
            const current = Number(video.currentTime || 0);
            if (Number.isFinite(current) && current > 0) {
                resumePosition = current;
            }
        };

        const cancelHeadProbe = () => {
            if (abortHeadProbe) {
                const abort = abortHeadProbe;
                abortHeadProbe = null;
                abort();
            }
        };

        const retryNonHls = () => {
            if (!isCurrent()) return;
            captureResumePosition();
            resetProgressTracking();
            const step = recovery.next('networkError');
            if (step.action === 'startLoad') {
                setCastStatus('网络波动，正在尝试恢复投屏...');
                positionRestored = false;
                if (castRetryTimer !== null) clearTimeout(castRetryTimer);
                castRetryTimer = setTimeout(() => {
                    castRetryTimer = null;
                    if (!isCurrent()) return;
                    positionRestored = false;
                    video.src = url;
                    video.load();
                }, step.delay);
                return;
            }
            setCastStatus('投屏播放失败，请返回原页面更换资源');
        };

        const onError = () => {
            if (!isCurrent()) return;
            captureResumePosition();
            resetProgressTracking();
            if (parseProxyPath(url)) {
                cancelHeadProbe();
                const headController = typeof AbortController === 'function' ? new AbortController() : null;
                let headTimer = null;
                let headSettled = false;
                const clearHeadTimer = () => {
                    if (headTimer !== null && typeof clearTimeout === 'function') {
                        clearTimeout(headTimer);
                        headTimer = null;
                    }
                };
                const finishHeadProbe = () => {
                    clearHeadTimer();
                    if (abortHeadProbe === abortCurrentHead) abortHeadProbe = null;
                };
                const abortCurrentHead = () => {
                    headSettled = true;
                    clearHeadTimer();
                    headController?.abort();
                };
                abortHeadProbe = abortCurrentHead;
                if (headController && typeof setTimeout === 'function') {
                    headTimer = setTimeout(() => {
                        headTimer = null;
                        headController.abort();
                    }, HEAD_PROBE_TIMEOUT_MS);
                }
                const fetchOptions = headController
                    ? { method: 'HEAD', credentials: 'same-origin', signal: headController.signal }
                    : { method: 'HEAD', credentials: 'same-origin' };
                fetch(url, fetchOptions)
                    .then(response => {
                        if (headSettled) return;
                        headSettled = true;
                        finishHeadProbe();
                        if (!isCurrent()) return;
                        if (response.status === 401) {
                            setCastStatus('投屏访问需要登录验证，请先在主页面重新登录后重试');
                        } else if (response.status === 403 || response.status === 404) {
                            setCastStatus('投屏播放失败，请返回原页面更换资源');
                        } else {
                            // Keep 405 (HEAD disallowed) and transient statuses on the retry path.
                            retryNonHls();
                        }
                    })
                    .catch(() => {
                        if (headSettled) return;
                        headSettled = true;
                        finishHeadProbe();
                        if (!isCurrent()) return;
                        retryNonHls();
                    });
            } else {
                retryNonHls();
            }
        };

        const applyNonHlsSeek = (markDoneOnFallback = false) => {
            if (positionRestored || !isCurrent()) return;
            const target = clampCastPosition(resumePosition, video.duration);
            if (target <= 0) {
                positionRestored = true;
                if (playingConfirmed) {
                    const current = Number(video.currentTime || 0);
                    if (Number.isFinite(current) && current >= 0) progressBaseline = current;
                }
                return;
            }
            restoreCastPosition(video, resumePosition);
            const applied = Number(video.currentTime || 0);
            if (markDoneOnFallback || Math.abs(applied - target) <= 2) {
                positionRestored = true;
                if (playingConfirmed && Number.isFinite(applied) && applied >= 0) {
                    progressBaseline = applied;
                }
            }
        };

        const onPlaying = () => {
            if (!isCurrent()) return;
            playingConfirmed = true;
            if (positionRestored) {
                const current = Number(video.currentTime || 0);
                if (Number.isFinite(current) && current >= 0) progressBaseline = current;
            }
        };

        const cleanupOverlayListeners = bindOverlayListeners();

        const onTimeUpdate = () => {
            if (!isCurrent() || !positionRestored) return;
            const current = Number(video.currentTime || 0);
            if (playingConfirmed && !progressResetDone && Number.isFinite(current) && current >= 0) {
                if (progressBaseline === null) {
                    progressBaseline = current;
                } else if (current - progressBaseline > 0.5) {
                    progressResetDone = true;
                    recovery.progress();
                }
            }
            captureResumePosition();
        };

        const onLoadedMetadata = () => {
            if (!isCurrent()) return;
            applyNonHlsSeek(false);
            tryStartCastPlayback(video, generation);
        };

        const onCanPlay = () => {
            if (!isCurrent()) return;
            applyNonHlsSeek(true);
        };

        video.addEventListener('error', onError);
        video.addEventListener('loadedmetadata', onLoadedMetadata);
        video.addEventListener('canplay', onCanPlay);
        video.addEventListener('playing', onPlaying);
        video.addEventListener('timeupdate', onTimeUpdate);
        castSourceCleanup = () => {
            cancelHeadProbe();
            cleanupOverlayListeners();
            video.removeEventListener?.('error', onError);
            video.removeEventListener?.('loadedmetadata', onLoadedMetadata);
            video.removeEventListener?.('canplay', onCanPlay);
            video.removeEventListener?.('playing', onPlaying);
            video.removeEventListener?.('timeupdate', onTimeUpdate);
        };
        video.src = url;
        video.load();
    }

    function initCastReceiver() {
        const video = document.getElementById('castVideo');
        const titleEl = document.getElementById('castTitle');
        const rawUrl = getCastParam('url');
        const url = validateCastStreamUrl(rawUrl);
        const title = getCastParam('title') || 'LibreTV 投屏';
        const requestedPosition = Number(getCastParam('position') || 0);

        document.title = `${title} - LibreTV 投屏`;
        if (titleEl) titleEl.textContent = title;

        if (!video || !url) {
            setCastStatus(rawUrl ? '不支持的投屏播放地址，请返回原页面重试' : '缺少投屏播放地址，请返回原页面重试');
            return;
        }

        video.disableRemotePlayback = false;
        video.setAttribute('x-webkit-airplay', 'allow');
        video.setAttribute('playsinline', 'true');

        setCastStatus('正在加载投屏视频...');
        attachCastSource(video, url, requestedPosition);
    }

    window.addEventListener('pagehide', destroyCastHls);
    window.addEventListener('beforeunload', destroyCastHls);
    window.initCastReceiver = initCastReceiver;
    document.addEventListener('DOMContentLoaded', initCastReceiver);
})();
