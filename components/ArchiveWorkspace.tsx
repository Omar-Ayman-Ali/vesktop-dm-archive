/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { classes } from "@utils/misc";
import {
    createRoot,
    PrivateChannelSortStore,
    React,
    SelectedChannelStore,
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    useStateFromStores,
} from "@webpack/common";
import type { Root } from "react-dom/client";

import { openArchivedDm } from "../engine/channelOpener";
import {
    cancelDiscoveryScan,
    isDiscoveryScanActive,
    pauseDiscoveryScan,
    resumeDiscoveryScan,
    startDiscoveryScan,
} from "../engine/discoveryEngine";
import { cancelMetadataEnrichment, isMetadataEnrichmentActive } from "../engine/metadataEnricher";
import { getDefaultScanDepth, settings } from "../settings";
import {
    closeArchiveWorkspace,
    getArchiveCounts,
    getOpenDmChannelIdSet,
    getVisibleArchiveEntries,
    setArchiveViewMode,
    setFilterTab,
    setManagePopoverOpen,
    setSearchQuery,
    setSortMode,
    useArchiveSnapshot,
    useScanState,
    useWorkspaceState,
} from "../store/archiveStore";
import type {
    ArchivedDmEntry,
    ArchiveFilterTab,
    ArchiveSortMode,
    ArchiveViewMode,
    DiscoveryDepth,
} from "../types";
import { ArchiveList } from "./ArchiveList";
import { ArchiveManagePopover } from "./ArchiveManagePopover";
import {
    ArchiveIcon,
    CloseIcon,
    ExpandViewIcon,
    PauseIcon,
    PlayIcon,
    ScanIcon,
    SearchIcon,
    SlidersIcon,
    SplitViewIcon,
    StopIcon,
} from "./Icons";

const ROOT_ID = "vc-dm-archive-root";

interface PanelGeometry {
    layout: "stage" | "split" | "floating";
    style?: React.CSSProperties;
}

const FILTER_TABS: readonly { id: ArchiveFilterTab; label: string }[] = [
    { id: "all", label: "All" },
    { id: "deleted", label: "Deleted" },
    { id: "closed", label: "Closed" },
    { id: "groups", label: "Groups" },
];

const SORT_OPTIONS: readonly { id: ArchiveSortMode; label: string }[] = [
    { id: "recent", label: "Newest" },
    { id: "oldest", label: "Oldest" },
    { id: "name", label: "A–Z" },
];

let workspaceRoot: Root | null = null;
let workspaceContainer: HTMLDivElement | null = null;

function formatWaitShort(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) return "";
    const seconds = Math.ceil(ms / 1000);
    return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

function findSidebarElements(): { dmSidebar: Element | null; genericSidebar: Element | null } {
    if (typeof document === "undefined") {
        return { dmSidebar: null, genericSidebar: null };
    }
    const dmSidebar = document.querySelector('[class*="privateChannels_"]');
    return {
        dmSidebar,
        genericSidebar: dmSidebar ?? document.querySelector('[class*="sidebar_"]'),
    };
}

function measureWorkspaceGeometry(viewMode: ArchiveViewMode): PanelGeometry {
    if (typeof document === "undefined" || typeof window === "undefined") {
        return { layout: "floating" };
    }

    const { dmSidebar, genericSidebar } = findSidebarElements();
    const sidebarRect = genericSidebar?.getBoundingClientRect();

    if (!sidebarRect || sidebarRect.width < 140 || sidebarRect.height < 200) {
        return { layout: "floating" };
    }

    const top = Math.max(0, Math.round(sidebarRect.top));

    if (viewMode === "split") {
        const left = Math.max(0, Math.round(sidebarRect.left));
        const desiredWidth = Math.min(360, Math.max(320, Math.round(sidebarRect.width + 80)));
        const maxAllowed = Math.max(280, Math.round(window.innerWidth * 0.42));
        const width = Math.min(desiredWidth, maxAllowed);
        return {
            layout: "split",
            style: {
                top: `${top}px`,
                left: `${left}px`,
                width: `${width}px`,
                bottom: "0px",
            },
        };
    }

    // In Full-Stage mode, align flush to the main stage when viewing DMs; fall back to centered floating overlay in servers
    if (!dmSidebar) {
        return { layout: "floating" };
    }

    const left = Math.max(0, Math.round(sidebarRect.right));
    if (window.innerWidth - left < 360) {
        return { layout: "floating" };
    }

    return {
        layout: "stage",
        style: {
            top: `${top}px`,
            left: `${left}px`,
            right: "0px",
            bottom: "0px",
        },
    };
}

function ArchiveWorkspaceContent() {
    const snap = useArchiveSnapshot();
    const workspace = useWorkspaceState();
    const { scan, enrich } = useScanState();
    const { keepClickedInPlace, closeOnChatOpen } = settings.use([
        "keepClickedInPlace",
        "closeOnChatOpen",
    ]);

    const currentChannelId = useStateFromStores(
        [SelectedChannelStore],
        () => SelectedChannelStore?.getChannelId?.() ?? null,
    );
    const openDmIds = useStateFromStores(
        [PrivateChannelSortStore],
        () => PrivateChannelSortStore?.getPrivateChannelIds?.() ?? [],
    );
    const [localQuery, setLocalQuery] = useState(workspace.searchQuery);
    const deferredQuery =
        typeof React.useDeferredValue === "function"
            ? React.useDeferredValue(localQuery)
            : localQuery;

    const [depth, setDepth] = useState<DiscoveryDepth>(() => getDefaultScanDepth());
    const [incremental, setIncremental] = useState(true);
    const [focusedIndex, setFocusedIndex] = useState(-1);
    const [bannerDismissedPhase, setBannerDismissedPhase] = useState<string | null>(null);
    const [geometry, setGeometry] = useState<PanelGeometry>({ layout: "floating" });

    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const manageWrapRef = useRef<HTMLDivElement | null>(null);
    const panelRef = useRef<HTMLDivElement | null>(null);

    // Sync store -> local input when cleared externally
    useEffect(() => {
        if (workspace.searchQuery !== localQuery && workspace.searchQuery === "") {
            setLocalQuery("");
        }
    }, [workspace.searchQuery]);

    // Push deferred input value into archiveStore for zero-lag typing
    useEffect(() => {
        if (deferredQuery !== workspace.searchQuery) {
            setSearchQuery(deferredQuery);
        }
    }, [deferredQuery, workspace.searchQuery]);

    // Re-show completion banner when a new scan begins
    useEffect(() => {
        if (scan.phase === "running" || scan.phase === "rate_limited") {
            setBannerDismissedPhase(null);
        }
    }, [scan.phase]);

    // Measure Discord sidebar rect for pixel-locked Stage / Split docking
    useLayoutEffect(() => {
        if (!workspace.workspaceOpen) return;

        const updateGeometry = () => {
            setGeometry(measureWorkspaceGeometry(workspace.viewMode));
        };
        updateGeometry();

        window.addEventListener("resize", updateGeometry);
        const { genericSidebar: sidebarEl } = findSidebarElements();
        const observer =
            typeof ResizeObserver !== "undefined" && sidebarEl
                ? new ResizeObserver(updateGeometry)
                : null;
        if (observer && sidebarEl) {
            observer.observe(sidebarEl);
        }

        return () => {
            window.removeEventListener("resize", updateGeometry);
            observer?.disconnect();
        };
    }, [workspace.workspaceOpen, workspace.viewMode]);

    // Close manage popover on outside click
    useEffect(() => {
        if (!workspace.workspaceOpen || !workspace.managePopoverOpen) return;
        const onMouseDown = (ev: MouseEvent) => {
            const target = ev.target as Node | null;
            if (!target) return;
            if (manageWrapRef.current?.contains(target)) return;
            setManagePopoverOpen(false);
        };
        document.addEventListener("mousedown", onMouseDown, true);
        return () => document.removeEventListener("mousedown", onMouseDown, true);
    }, [workspace.workspaceOpen, workspace.managePopoverOpen]);

    const openSet = useMemo(
        () => getOpenDmChannelIdSet(),
        [
            snap.entriesVersion,
            snap.sessionOpenedIds,
            openDmIds,
            workspace.workspaceOpen,
            keepClickedInPlace,
        ],
    );

    const counts = useMemo(
        () => getArchiveCounts(openSet, Boolean(keepClickedInPlace)),
        [openSet, snap.entriesVersion, snap.sessionOpenedIds, keepClickedInPlace],
    );

    const visibleEntries = useMemo(
        () => getVisibleArchiveEntries(openSet, Boolean(keepClickedInPlace)),
        [
            openSet,
            snap.entriesVersion,
            snap.sessionOpenedIds,
            keepClickedInPlace,
            workspace.filterTab,
            workspace.sortMode,
            workspace.searchQuery,
        ],
    );

    // Clamp keyboard focus when filtered list shrinks
    useEffect(() => {
        if (focusedIndex >= visibleEntries.length) {
            setFocusedIndex(visibleEntries.length > 0 ? visibleEntries.length - 1 : -1);
        }
    }, [focusedIndex, visibleEntries.length]);

    const handleOpenEntry = useCallback(
        (entry: ArchivedDmEntry) => {
            void openArchivedDm(entry).then(ok => {
                if (ok && workspace.viewMode === "stage" && closeOnChatOpen) {
                    closeArchiveWorkspace();
                }
            });
        },
        [workspace.viewMode, closeOnChatOpen],
    );

    // Keyboard navigation while workspace is open
    useEffect(() => {
        if (!workspace.workspaceOpen) return;

        const onKeyDown = (ev: KeyboardEvent) => {
            const target = ev.target as HTMLElement | null;
            const inTextarea = target?.tagName === "TEXTAREA";
            const inSearchInput = target === searchInputRef.current;

            // Leave Discord's own text fields alone (the chat box stays usable beside the split view)
            const typing = target?.isContentEditable || inTextarea || target?.tagName === "INPUT";
            if (typing && !panelRef.current?.contains(target)) return;
            // A focused button or menu keeps Enter; the sort menu also keeps its arrow keys
            if (ev.key === "Enter" && (target?.tagName === "BUTTON" || target?.tagName === "SELECT")) return;
            if (target?.tagName === "SELECT" && (ev.key === "ArrowUp" || ev.key === "ArrowDown")) return;

            if (ev.key === "Escape") {
                ev.preventDefault();
                ev.stopPropagation();
                if (workspace.managePopoverOpen) {
                    setManagePopoverOpen(false);
                    return;
                }
                if (localQuery) {
                    setLocalQuery("");
                    setSearchQuery("");
                    return;
                }
                closeArchiveWorkspace();
                return;
            }

            if (inTextarea) return;

            if (
                (ev.key === "/" && !inSearchInput && target?.tagName !== "INPUT") ||
                ((ev.ctrlKey || ev.metaKey) &&
                    ev.key.toLowerCase() === "f" &&
                    panelRef.current?.contains(target))
            ) {
                ev.preventDefault();
                ev.stopPropagation();
                searchInputRef.current?.focus();
                searchInputRef.current?.select();
                return;
            }

            if (ev.key === "ArrowDown") {
                if (visibleEntries.length === 0) return;
                ev.preventDefault();
                setFocusedIndex(prev =>
                    prev < 0 ? 0 : Math.min(visibleEntries.length - 1, prev + 1),
                );
                return;
            }

            if (ev.key === "ArrowUp") {
                if (visibleEntries.length === 0) return;
                ev.preventDefault();
                setFocusedIndex(prev => (prev <= 0 ? 0 : prev - 1));
                return;
            }

            if (ev.key === "Enter" && !workspace.managePopoverOpen) {
                const targetEntry =
                    focusedIndex >= 0
                        ? visibleEntries[focusedIndex]
                        : inSearchInput && visibleEntries.length > 0
                          ? visibleEntries[0]
                          : null;
                if (targetEntry) {
                    ev.preventDefault();
                    handleOpenEntry(targetEntry);
                }
            }
        };

        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [
        workspace.workspaceOpen,
        workspace.managePopoverOpen,
        localQuery,
        visibleEntries,
        focusedIndex,
        handleOpenEntry,
    ]);

    if (!workspace.workspaceOpen) return null;

    const isSplit = geometry.layout === "split";
    const isFloating = geometry.layout === "floating";

    const scanRunning =
        scan.phase === "running" || scan.phase === "rate_limited" || isDiscoveryScanActive();
    const scanPaused = scan.phase === "paused";
    const scanActive = scanRunning || scanPaused;
    const isEnriching = enrich.running || isMetadataEnrichmentActive();

    const showScanBanner =
        scanActive ||
        isEnriching ||
        ((scan.phase === "completed" || scan.phase === "cancelled" || scan.phase === "error") &&
            bannerDismissedPhase !== `${scan.phase}:${scan.requestsSent}:${scan.discoveredTotal}`);

    const scanPercent =
        scan.totalEstimatedRequests > 0
            ? Math.min(100, Math.round((scan.requestsSent / scan.totalEstimatedRequests) * 100))
            : scan.phase === "completed"
              ? 100
              : 0;

    const enrichPercent =
        enrich.total > 0 ? Math.min(100, Math.round((enrich.done / enrich.total) * 100)) : 0;

    const waitLabel = formatWaitShort(scan.waitRemainingMs);
    const hasActiveFilter = workspace.filterTab !== "all" || Boolean(localQuery.trim());

    const handleQuickScan = () => {
        void startDiscoveryScan({ depth, incremental });
    };

    const handleClearFilters = () => {
        setLocalQuery("");
        setSearchQuery("");
        setFilterTab("all");
    };

    const toggleSplitMode = () => {
        setArchiveViewMode(workspace.viewMode === "split" ? "stage" : "split");
    };

    const panelContent = (
        <div
            ref={panelRef}
            className={classes(
                "vc-da-workspace",
                isSplit && "vc-da-workspace-split",
                isFloating && "vc-da-workspace-floating",
            )}
            style={isFloating ? undefined : geometry.style}
            role="region"
            aria-label="DM Archive Workspace"
        >
            <div className="vc-da-topbar">
                <div className="vc-da-topbar-left">
                    <span className="vc-da-topbar-icon">
                        <ArchiveIcon width={20} height={20} />
                    </span>
                    <span className="vc-da-topbar-title">DM Archive</span>
                    {!isSplit && (
                        <>
                            <span className="vc-da-topbar-divider" aria-hidden="true" />
                            <div
                                className="vc-da-tabs"
                                role="tablist"
                                aria-label="Filter archived DMs"
                            >
                                {FILTER_TABS.map(tab => {
                                    const active = workspace.filterTab === tab.id;
                                    const tabCount = counts[tab.id];
                                    return (
                                        <button
                                            key={tab.id}
                                            type="button"
                                            role="tab"
                                            aria-selected={active}
                                            className={classes(
                                                "vc-da-tab",
                                                active && "vc-da-tab-active",
                                            )}
                                            onClick={() => setFilterTab(tab.id)}
                                        >
                                            <span>{tab.label}</span>
                                            <span className="vc-da-tab-count">
                                                {tabCount.toLocaleString()}
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>
                        </>
                    )}
                </div>

                <div className="vc-da-topbar-right">
                    {!scanActive && (
                        <button
                            type="button"
                            className="vc-da-scan-cta"
                            onClick={handleQuickScan}
                            title={`Scan for closed & deleted DMs (${depth}, ${incremental ? "new history only" : "rescan everything"})`}
                            aria-label="Scan for closed and deleted DMs"
                        >
                            <ScanIcon width={16} height={16} />
                            {!isSplit && <span>Scan</span>}
                        </button>
                    )}

                    <button
                        type="button"
                        className={classes("vc-da-icon-btn", isSplit && "vc-da-icon-btn-active")}
                        onClick={toggleSplitMode}
                        title={isSplit ? "Expand to full view" : "Dock beside chat"}
                        aria-label={
                            isSplit ? "Expand to full view" : "Dock beside chat"
                        }
                    >
                        {isSplit ? (
                            <ExpandViewIcon width={16} height={16} />
                        ) : (
                            <SplitViewIcon width={16} height={16} />
                        )}
                    </button>

                    <div ref={manageWrapRef} className="vc-da-manage-anchor">
                        <button
                            type="button"
                            className={classes(
                                "vc-da-icon-btn",
                                workspace.managePopoverOpen && "vc-da-icon-btn-active",
                            )}
                            onClick={() => setManagePopoverOpen(!workspace.managePopoverOpen)}
                            title="Scan and manage"
                            aria-label="Scan and manage options"
                            aria-expanded={workspace.managePopoverOpen}
                        >
                            <SlidersIcon width={16} height={16} />
                        </button>

                        {workspace.managePopoverOpen && (
                            <ArchiveManagePopover
                                counts={counts}
                                depth={depth}
                                incremental={incremental}
                                onDepthChange={setDepth}
                                onIncrementalChange={setIncremental}
                                onClose={() => setManagePopoverOpen(false)}
                            />
                        )}
                    </div>

                    <button
                        type="button"
                        className="vc-da-icon-btn"
                        onClick={() => closeArchiveWorkspace()}
                        title="Close DM Archive (Esc)"
                        aria-label="Close DM Archive"
                    >
                        <CloseIcon width={16} height={16} />
                    </button>
                </div>
            </div>

            <div className="vc-da-controls-bar">
                <div className="vc-da-search-row">
                    <div className="vc-da-search-box">
                        <span className="vc-da-search-icon">
                            <SearchIcon width={15} height={15} />
                        </span>
                        <input
                            ref={searchInputRef}
                            type="text"
                            className="vc-da-search-input"
                            value={localQuery}
                            onChange={e => setLocalQuery(e.target.value)}
                            placeholder={
                                isSplit
                                    ? "Search archived DMs..."
                                    : "Search by name, @username, year, note or ID..."
                            }
                            aria-label="Search archived DMs"
                            spellCheck={false}
                            autoComplete="off"
                        />
                        {localQuery && (
                            <button
                                type="button"
                                className="vc-da-search-clear"
                                onClick={() => {
                                    setLocalQuery("");
                                    setSearchQuery("");
                                    searchInputRef.current?.focus();
                                }}
                                title="Clear search"
                                aria-label="Clear search"
                            >
                                <CloseIcon width={13} height={13} />
                            </button>
                        )}
                    </div>

                    <select
                        className="vc-da-sort-select"
                        value={workspace.sortMode}
                        onChange={e => setSortMode(e.target.value as ArchiveSortMode)}
                        aria-label="Sort archived DMs"
                    >
                        {SORT_OPTIONS.map(opt => (
                            <option key={opt.id} value={opt.id}>
                                {opt.label}
                            </option>
                        ))}
                    </select>
                </div>

                {isSplit && (
                    <div
                        className="vc-da-split-tabs"
                        role="tablist"
                        aria-label="Filter archived DMs"
                    >
                        {FILTER_TABS.map(tab => {
                            const active = workspace.filterTab === tab.id;
                            const tabCount = counts[tab.id];
                            return (
                                <button
                                    key={tab.id}
                                    type="button"
                                    role="tab"
                                    aria-selected={active}
                                    className={classes(
                                        "vc-da-split-tab",
                                        active && "vc-da-split-tab-active",
                                    )}
                                    onClick={() => setFilterTab(tab.id)}
                                >
                                    <span>{tab.label}</span>
                                    <span className="vc-da-tab-count">
                                        {tabCount.toLocaleString()}
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                )}
            </div>

            {showScanBanner && (
                <div
                    className={classes(
                        "vc-da-live-banner",
                        scan.phase === "rate_limited" && "vc-da-live-banner-warn",
                        scan.phase === "error" && "vc-da-live-banner-error",
                        scan.phase === "completed" && !isEnriching && "vc-da-live-banner-success",
                    )}
                >
                    <div className="vc-da-live-banner-top">
                        <div className="vc-da-live-banner-status" role={scan.phase === "error" ? "alert" : "status"}>
                            {(scanActive || isEnriching) && (
                                <span
                                    className={classes(
                                        "vc-da-pulse-dot",
                                        scanPaused && "vc-da-pulse-dot-paused",
                                    )}
                                    aria-hidden="true"
                                />
                            )}
                            <span className="vc-da-live-banner-text" dir="auto">
                                {isEnriching && !scanActive
                                    ? `Fetching names (${enrich.done.toLocaleString()} of ${enrich.total.toLocaleString()})...`
                                    : scan.phase === "rate_limited" && waitLabel
                                      ? `Rate limited. Waiting ${waitLabel}`
                                      : scan.errorMessage
                                        ? scan.errorMessage
                                        : scan.stageLabel || `Scan ${scan.phase}`}
                            </span>
                        </div>

                        <div className="vc-da-live-banner-right">
                            {isEnriching && !scanActive ? (
                                <Button variant="secondary" size="xs" onClick={cancelMetadataEnrichment}>
                                    Cancel
                                </Button>
                            ) : scanActive ? (
                                <>
                                    <Button
                                        variant={scanPaused ? "primary" : "secondary"}
                                        size="xs"
                                        onClick={scanPaused ? resumeDiscoveryScan : pauseDiscoveryScan}
                                    >
                                        <span className="vc-da-btn-inline">
                                            {scanPaused
                                                ? <PlayIcon width={12} height={12} />
                                                : <PauseIcon width={12} height={12} />}
                                            <span>{scanPaused ? "Resume" : "Pause"}</span>
                                        </span>
                                    </Button>
                                    <Button variant="dangerSecondary" size="xs" onClick={cancelDiscoveryScan}>
                                        <span className="vc-da-btn-inline">
                                            <StopIcon width={12} height={12} />
                                            <span>Stop scan</span>
                                        </span>
                                    </Button>
                                </>
                            ) : (
                                <button
                                    type="button"
                                    className="vc-da-banner-dismiss"
                                    onClick={() =>
                                        setBannerDismissedPhase(
                                            `${scan.phase}:${scan.requestsSent}:${scan.discoveredTotal}`,
                                        )
                                    }
                                    title="Dismiss"
                                    aria-label="Dismiss scan summary"
                                >
                                    <CloseIcon width={16} height={16} />
                                </button>
                            )}
                        </div>
                    </div>

                    <span className="vc-da-live-banner-meta">
                        {isEnriching && !scanActive
                            ? `${enrichPercent}%`
                            : `${scan.discoveredTotal.toLocaleString()} found${scan.newlyAdded > 0 ? ` (+${scan.newlyAdded.toLocaleString()} new)` : ""}${scan.deletedAccountsFound > 0 ? ` · ${scan.deletedAccountsFound} deleted` : ""}`}
                    </span>

                    {(scanActive || isEnriching) && (
                        <div
                            className="vc-da-progress-track"
                            role="progressbar"
                            aria-label={scanActive ? "Scan progress" : "Name fetch progress"}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={isEnriching && !scanActive ? enrichPercent : scanPercent}
                        >
                            <div
                                className={classes(
                                    "vc-da-progress-fill",
                                    scan.phase === "rate_limited" && "vc-da-progress-fill-warn",
                                    scan.phase === "error" && "vc-da-progress-fill-error",
                                )}
                                style={{
                                    width: `${isEnriching && !scanActive ? enrichPercent : scanPercent}%`,
                                }}
                            />
                        </div>
                    )}
                </div>
            )}

            <div className="vc-da-list-meta-bar">
                <span>
                    {hasActiveFilter
                        ? `Showing ${visibleEntries.length.toLocaleString()} of ${counts.all.toLocaleString()} archived DMs`
                        : `${visibleEntries.length.toLocaleString()} archived DM${visibleEntries.length === 1 ? "" : "s"}`}
                </span>
                {!isSplit && (
                    <span className="vc-da-kbd-hints">
                        ↑↓ Navigate · Enter Open · / Search · Esc Close
                    </span>
                )}
            </div>

            <ArchiveList
                entries={visibleEntries}
                sortMode={workspace.sortMode}
                viewMode={isSplit ? "split" : "stage"}
                initialScrollTop={workspace.scrollTop}
                currentChannelId={currentChannelId}
                focusedIndex={focusedIndex}
                hasActiveFilter={hasActiveFilter}
                scanActive={scanActive}
                onFocusedIndexChange={setFocusedIndex}
                onOpenEntry={handleOpenEntry}
                onStartQuickScan={handleQuickScan}
                onOpenManage={() => setManagePopoverOpen(true)}
                onClearFilters={handleClearFilters}
            />
        </div>
    );

    if (isFloating) {
        return (
            <div
                className="vc-da-floating-backdrop"
                onMouseDown={ev => {
                    if (ev.target === ev.currentTarget) {
                        closeArchiveWorkspace();
                    }
                }}
            >
                {panelContent}
            </div>
        );
    }

    return panelContent;
}

export function mountArchiveWorkspace(): void {
    if (typeof document === "undefined") return;

    if (!workspaceContainer || !workspaceContainer.isConnected) {
        const existing = document.getElementById(ROOT_ID);
        if (existing instanceof HTMLDivElement) {
            workspaceContainer = existing;
        } else {
            workspaceContainer = document.createElement("div");
            workspaceContainer.id = ROOT_ID;
            document.body.appendChild(workspaceContainer);
        }
    }

    if (!workspaceRoot) {
        workspaceRoot = createRoot(workspaceContainer);
    }

    workspaceRoot.render(
        <ErrorBoundary noop>
            <ArchiveWorkspaceContent />
        </ErrorBoundary>,
    );
}

export function unmountArchiveWorkspace(): void {
    try {
        workspaceRoot?.unmount();
    } catch {
        // Ignore teardown unmount errors
    }
    workspaceRoot = null;
    workspaceContainer?.remove();
    workspaceContainer = null;
}
