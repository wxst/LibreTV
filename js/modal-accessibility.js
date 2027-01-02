(() => {
    // Shared visibility helper exported for other frontend modules without polluting global lexical scope.
    const isElementVisible = typeof window !== 'undefined' && typeof window.SourceUtils?.isElementVisible === 'function'
        ? window.SourceUtils.isElementVisible
        : (typeof window !== 'undefined' && typeof window.isElementVisible === 'function'
            ? window.isElementVisible
            : el => {
                if (!el || el.hidden) return false;
                const inlineDisplay = el.style?.display;
                if (inlineDisplay === 'none') return false;
                if (inlineDisplay) return true;
                return !el.classList?.contains?.('hidden');
            });
    if (typeof window !== 'undefined' && typeof window.isElementVisible !== 'function') {
        window.isElementVisible = isElementVisible;
    }

    // Keep keyboard focus inside active dialogs (static and dynamic), manage drawers on Esc/focus, and return focus on close.
    document.addEventListener('DOMContentLoaded', () => {
    const FOCUSABLE_SELECTOR = 'button:not([disabled]),a[href],input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
    const closeByButtonOrRemove = (modal, selector) => {
        const closeBtn = modal.querySelector(selector);
        if (closeBtn) closeBtn.click();
        else modal.remove();
    };
    const isAuthBlocked = () => {
        if (typeof window.isUiAuthBlocked === 'function') {
            return Boolean(window.isUiAuthBlocked());
        }
        return typeof window.isAuthReadyForApp === 'function' ? !window.isAuthReadyForApp() : false;
    };

    const MODAL_CONFIGS = {
        modal: {
            labelId: 'modalTitle',
            onEscape: () => window.closeModal?.()
        },
        passwordModal: {
            label: '访问验证',
            onEscape: () => {
                if (!isAuthBlocked()) window.hidePasswordModal?.();
            }
        },
        disclaimerModal: {
            label: '使用声明',
            onEscape: modal => {
                modal.style.display = 'none';
                window.notifyDisclaimerClosed?.();
            }
        },
        firstRunGuideModal: {
            label: '首次使用',
            onEscape: modal => {
                if (typeof window.dismissFirstRunGuide === 'function') {
                    window.dismissFirstRunGuide();
                } else {
                    modal.remove();
                }
            }
        },
        tagManageModal: {
            label: '标签管理',
            onEscape: modal => closeByButtonOrRemove(modal, '#closeTagModal')
        },
        messageBoxModal: {
            label: '提示',
            onEscape: modal => closeByButtonOrRemove(modal, '#closeBoxModal')
        },
        showImportBoxModal: {
            label: '导入配置',
            onEscape: modal => closeByButtonOrRemove(modal, '#closeBoxModal')
        },
        importUrlModal: {
            label: '从URL导入配置',
            onEscape: modal => closeByButtonOrRemove(modal, '#closeUrlModal')
        }
    };

    const DRAWER_CONFIGS = {
        settingsPanel: {
            onEscape: () => {
                if (typeof window.closeSettingsPanel === 'function') {
                    window.closeSettingsPanel();
                } else {
                    const panel = document.getElementById('settingsPanel');
                    panel?.classList?.remove?.('show');
                    panel?.setAttribute?.('aria-hidden', 'true');
                    if (panel) panel.inert = true;
                }
            }
        },
        historyPanel: {
            onEscape: () => {
                if (typeof window.closeHistoryPanel === 'function') {
                    window.closeHistoryPanel();
                } else {
                    const panel = document.getElementById('historyPanel');
                    panel?.classList?.remove?.('show');
                    panel?.setAttribute?.('aria-hidden', 'true');
                    if (panel) panel.inert = true;
                }
            }
        }
    };

    const boundModals = new WeakSet();
    const modalState = new WeakMap();
    const boundDrawers = new WeakSet();
    const drawerState = new WeakMap();

    const isModalOpen = modal => Boolean(modal?.isConnected) && isElementVisible(modal);

    const isAnyModalOpen = () => {
        for (const id of Object.keys(MODAL_CONFIGS)) {
            const modal = document.getElementById(id);
            if (modal && isModalOpen(modal)) return true;
        }
        return false;
    };

    const isDrawerOpen = panel => {
        if (!panel?.isConnected) return false;
        if (panel.hidden || panel.style?.display === 'none') return false;
        return Boolean(panel.classList?.contains?.('show'));
    };

    const isAnyDrawerOpen = excludePanel => {
        for (const id of Object.keys(DRAWER_CONFIGS)) {
            const drawer = document.getElementById(id);
            if (drawer && drawer !== excludePanel && isDrawerOpen(drawer)) return true;
        }
        return false;
    };

    const applyLabel = (modal, config) => {
        if (config.labelId && document.getElementById(config.labelId)) {
            modal.setAttribute('aria-labelledby', config.labelId);
            return;
        }
        const heading = modal.querySelector('h2,h3,h4');
        if (heading) {
            if (!heading.id) heading.id = `${modal.id}Title`;
            modal.setAttribute('aria-labelledby', heading.id);
        } else if (config.label) {
            modal.removeAttribute('aria-labelledby');
            modal.setAttribute('aria-label', config.label);
        }
    };

    const getFocusable = container => [...(container?.querySelectorAll?.(FOCUSABLE_SELECTOR) || [])]
        .filter(element => element.getClientRects?.().length);

    const syncModalState = modal => {
        const state = modalState.get(modal);
        if (!state) return;
        const isOpen = isModalOpen(modal);
        if (isOpen && !state.wasOpen) {
            state.previousFocus = document.activeElement;
            if (!modal.contains(document.activeElement)) {
                (getFocusable(modal)[0] || modal).focus();
            }
        } else if (!isOpen && state.wasOpen && state.previousFocus?.isConnected) {
            state.previousFocus.focus();
            state.previousFocus = null;
        }
        state.wasOpen = isOpen;
    };

    const syncDrawerState = panel => {
        const state = drawerState.get(panel);
        if (!state) return;
        const isOpen = isDrawerOpen(panel);
        if (isOpen && !state.wasOpen) {
            const active = document.activeElement;
            if (active && !panel.contains(active)) {
                let inheritedFocus = null;
                for (const id of Object.keys(DRAWER_CONFIGS)) {
                    const other = document.getElementById(id);
                    if (!other || other === panel || !other.contains(active)) continue;
                    const otherState = drawerState.get(other);
                    if (otherState?.previousFocus?.isConnected) {
                        inheritedFocus = otherState.previousFocus;
                    }
                    break;
                }
                state.previousFocus = inheritedFocus || active;
            }
            // Clear inert before focusing in case another script toggled .show first.
            if (panel.inert) {
                panel.inert = false;
                panel.removeAttribute?.('inert');
            }
            if (!panel.contains(document.activeElement)) {
                (getFocusable(panel)[0] || panel).focus?.();
            }
        } else if (!isOpen && state.wasOpen) {
            if (!isAnyModalOpen() && !isAnyDrawerOpen(panel) && state.previousFocus?.isConnected && typeof state.previousFocus.focus === 'function') {
                state.previousFocus.focus();
            }
            state.previousFocus = null;
        }
        state.wasOpen = isOpen;
    };

    const bindDrawer = (panel, config) => {
        if (!panel || boundDrawers.has(panel)) return;
        boundDrawers.add(panel);
        if (panel.getAttribute?.('tabindex') == null) {
            panel.tabIndex = -1;
        }

        const state = { previousFocus: null, wasOpen: isDrawerOpen(panel) };
        drawerState.set(panel, state);

        const attrObserver = new MutationObserver(() => {
            syncDrawerState(panel);
        });
        attrObserver.observe(panel, {
            attributes: true,
            attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'inert']
        });
        state.observer = attrObserver;

        panel.addEventListener('keydown', event => {
            if (event.key !== 'Escape') return;
            if (isAnyModalOpen()) return;
            if (!isDrawerOpen(panel)) return;
            event.preventDefault();
            config.onEscape(panel, event);
        });
    };

    const bindModal = (modal, config) => {
        if (!modal || boundModals.has(modal)) return;
        boundModals.add(modal);
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        modal.tabIndex = -1;
        applyLabel(modal, config);

        const state = { previousFocus: null, wasOpen: false };
        modalState.set(modal, state);

        const attrObserver = new MutationObserver(() => {
            applyLabel(modal, config);
            syncModalState(modal);
        });
        attrObserver.observe(modal, {
            attributes: true,
            attributeFilter: ['class', 'style', 'hidden'],
            childList: true
        });
        state.observer = attrObserver;

        modal.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                event.preventDefault();
                config.onEscape(modal, event);
                return;
            }
            if (event.key !== 'Tab') return;
            const focusable = getFocusable(modal);
            if (!focusable.length) {
                event.preventDefault();
                modal.focus();
                return;
            }
            const first = focusable[0];
            const last = focusable.at(-1);
            const active = document.activeElement;
            if (!modal.contains(active)) {
                event.preventDefault();
                (event.shiftKey ? last : first).focus();
            } else if (event.shiftKey && (active === first || active === modal)) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && active === last) {
                event.preventDefault();
                first.focus();
            }
        });

        // Dynamic dialogs are appended already visible.
        syncModalState(modal);
    };

    const scanNode = node => {
        if (!node || node.nodeType !== 1) return;
        if (node.id && MODAL_CONFIGS[node.id]) {
            bindModal(node, MODAL_CONFIGS[node.id]);
        }
        for (const [id, config] of Object.entries(MODAL_CONFIGS)) {
            const match = node.id === id ? node : node.querySelector?.(`#${id}`);
            if (match) bindModal(match, config);
        }
        for (const [id, config] of Object.entries(DRAWER_CONFIGS)) {
            const match = node.id === id ? node : node.querySelector?.(`#${id}`);
            if (match) bindDrawer(match, config);
        }
    };

    for (const [id, config] of Object.entries(MODAL_CONFIGS)) {
        const existing = document.getElementById(id);
        if (existing) bindModal(existing, config);
    }

    for (const [id, config] of Object.entries(DRAWER_CONFIGS)) {
        const existing = document.getElementById(id);
        if (existing) bindDrawer(existing, config);
    }

    document.addEventListener?.('keydown', event => {
        if (event.key !== 'Escape' || event.defaultPrevented || isAnyModalOpen()) return;
        for (const [id, config] of Object.entries(DRAWER_CONFIGS)) {
            const panel = document.getElementById(id);
            if (panel && isDrawerOpen(panel)) {
                event.preventDefault();
                config.onEscape(panel, event);
                return;
            }
        }
    });

    if (document.body) {
        const bodyObserver = new MutationObserver(mutations => {
            for (const mutation of mutations) {
                for (const node of mutation.addedNodes) {
                    scanNode(node);
                }
                for (const node of mutation.removedNodes) {
                    if (node?.nodeType !== 1) continue;
                    const candidates = [node, ...(node.querySelectorAll?.('[role="dialog"]') || [])];
                    for (const candidate of candidates) {
                        const state = modalState.get(candidate);
                        if (!state) continue;
                        state.observer?.disconnect();
                        if (state.wasOpen && state.previousFocus?.isConnected) {
                            state.previousFocus.focus();
                            state.previousFocus = null;
                        }
                        state.wasOpen = false;
                    }
                }
            }
        });
        bodyObserver.observe(document.body, { childList: true });
    }
    });
})();
