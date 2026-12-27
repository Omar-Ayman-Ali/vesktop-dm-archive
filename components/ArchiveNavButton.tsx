/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ErrorBoundary from "@components/ErrorBoundary";
import { classes } from "@utils/misc";
import { findComponentByCodeLazy } from "@webpack";
import {
    ContextMenuApi,
    FluxDispatcher,
    Menu,
    PrivateChannelSortStore,
    React,
    useEffect,
    useMemo,
    useStateFromStores,
} from "@webpack/common";

import { startDiscoveryScan } from "../engine/discoveryEngine";
import { getDefaultScanDepth, settings } from "../settings";
import {
    getArchiveCounts,
    getOpenDmChannelIdSet,
    openArchiveWorkspace,
    toggleArchiveWorkspace,
    useArchiveSnapshot,
    useScanState,
    useWorkspaceState,
} from "../store/archiveStore";
import { ArchiveIcon } from "./Icons";

const HeaderBarIcon = findComponentByCodeLazy(".HEADER_BAR_BADGE_BOTTOM,", 'position:"bottom"');

let primaryNavMountCount = 0;
let primaryNavRendered = false;

export function markPrimaryNavRendered(): void {
    primaryNavRendered = true;
}

export function resetPrimaryNavRendered(): void {
    primaryNavRendered = false;
    primaryNavMountCount = 0;
}

export function isPrimaryNavMounted(): boolean {
    return primaryNavRendered || primaryNavMountCount > 0;
}

function NavContextMenuBody() {
    return (
        <Menu.Menu
            navId="vc-dmarchive-nav-menu"
            onClose={() => FluxDispatcher.dispatch({ type: "CONTEXT_MENU_CLOSE" })}
            aria-label="DM Archive Quick Actions"
        >
            <Menu.MenuItem
                id="vc-da-nav-open-stage"
                label="Open DM Archive"
                action={() => openArchiveWorkspace({ viewMode: "stage" })}
            />
            <Menu.MenuItem
                id="vc-da-nav-open-split"
                label="Open in Split View"
                action={() => openArchiveWorkspace({ viewMode: "split" })}
            />
            <Menu.MenuSeparator />
            <Menu.MenuItem
                id="vc-da-nav-quick-scan"
                label="Start Quick Scan"
                action={() => {
                    openArchiveWorkspace();
                    void startDiscoveryScan({ depth: getDefaultScanDepth(), incremental: true });
                }}
            />
            <Menu.MenuItem
                id="vc-da-nav-manage"
                label="Import Data Package / Manage..."
                action={() => openArchiveWorkspace({ openManage: true })}
            />
        </Menu.Menu>
    );
}

function openNavContextMenu(e: React.MouseEvent): void {
    e.preventDefault();
    e.stopPropagation();
    ContextMenuApi.openContextMenu(e, () => (
        <ErrorBoundary noop>
            <NavContextMenuBody />
        </ErrorBoundary>
    ));
}

function ArchiveSidebarNavButtonInner({ isFallback = false }: { isFallback?: boolean }) {
    const snap = useArchiveSnapshot();
    const { workspaceOpen } = useWorkspaceState();
    const { scan } = useScanState();
    const openDmIds = useStateFromStores(
        [PrivateChannelSortStore],
        () => PrivateChannelSortStore?.getPrivateChannelIds?.() ?? [],
    );
    const { showSidebarNavButton, keepClickedInPlace } = settings.use([
        "showSidebarNavButton",
        "keepClickedInPlace",
    ]);

    useEffect(() => {
        if (isFallback) return;
        primaryNavRendered = true;
        primaryNavMountCount += 1;
        return () => {
            primaryNavMountCount = Math.max(0, primaryNavMountCount - 1);
        };
    }, [isFallback]);

    const count = useMemo(() => {
        const openSet = getOpenDmChannelIdSet();
        return getArchiveCounts(openSet, Boolean(keepClickedInPlace)).all;
    }, [snap.entriesVersion, snap.sessionOpenedIds, openDmIds, keepClickedInPlace]);

    if (!showSidebarNavButton) return null;

    const scanRunning = scan.phase === "running" || scan.phase === "rate_limited";
    const scanPaused = scan.phase === "paused";
    const showPulse = scanRunning || scanPaused;

    return (
        <div className="vc-da-nav-slot">
            <button
                type="button"
                className={classes("vc-da-nav-btn", workspaceOpen && "vc-da-nav-btn-active")}
                onClick={() => toggleArchiveWorkspace()}
                onContextMenu={openNavContextMenu}
                aria-pressed={workspaceOpen}
                title={
                    showPulse
                        ? `DM Archive — Scanning (${scan.discoveredTotal.toLocaleString()} found)`
                        : `DM Archive (${count.toLocaleString()} archived)`
                }
            >
                <span className="vc-da-nav-icon">
                    <ArchiveIcon width={20} height={20} />
                </span>
                <span className="vc-da-nav-label">DM Archive</span>
                <span className="vc-da-nav-trailing">
                    {showPulse && (
                        <span
                            className={classes(
                                "vc-da-pulse-dot",
                                scanPaused && "vc-da-pulse-dot-paused",
                            )}
                            aria-hidden="true"
                        />
                    )}
                    {count > 0 && <span className="vc-da-nav-badge">{count.toLocaleString()}</span>}
                </span>
            </button>
        </div>
    );
}

export function ArchiveSidebarNavButton({ isFallback = false }: { isFallback?: boolean }) {
    return (
        <ErrorBoundary noop>
            <ArchiveSidebarNavButtonInner isFallback={isFallback} />
        </ErrorBoundary>
    );
}

function ArchiveTitlebarButtonInner() {
    const { showTitlebarButton } = settings.use(["showTitlebarButton"]);
    const { workspaceOpen } = useWorkspaceState();
    const { scan } = useScanState();

    if (!showTitlebarButton) return null;

    const scanRunning = scan.phase === "running" || scan.phase === "rate_limited";
    const scanPaused = scan.phase === "paused";

    return (
        <HeaderBarIcon
            className="vc-da-titlebar-btn"
            selected={workspaceOpen}
            tooltip={
                scanRunning
                    ? `DM Archive (Scanning — ${scan.discoveredTotal.toLocaleString()} found)`
                    : "DM Archive (Ctrl+Shift+A)"
            }
            onClick={() => toggleArchiveWorkspace()}
            onContextMenu={openNavContextMenu}
            icon={() => (
                <span className="vc-da-titlebar-icon-wrap">
                    <ArchiveIcon width={18} height={18} />
                    {(scanRunning || scanPaused) && (
                        <span
                            className={classes(
                                "vc-da-titlebar-dot",
                                scanPaused && "vc-da-pulse-dot-paused",
                            )}
                            aria-hidden="true"
                        />
                    )}
                </span>
            )}
        />
    );
}

export function ArchiveTitlebarButton() {
    return (
        <ErrorBoundary noop>
            <ArchiveTitlebarButtonInner />
        </ErrorBoundary>
    );
}
