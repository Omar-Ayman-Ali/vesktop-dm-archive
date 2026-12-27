/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export const ARCHIVE_SENTINEL_PREFIX = "__vc_dmarchive_";
export const ARCHIVE_HEADER_ID = "__vc_dmarchive_header__";
export const ARCHIVE_EMPTY_ID = "__vc_dmarchive_empty__";
export const ARCHIVE_CHANNEL_PREFIX = "__vc_dmarchive_ch:";
export const ARCHIVE_NAV_ID = "__vc_dmarchive_nav__";

export type DiscoverySource =
    | "store"
    | "read_state"
    | "affinity"
    | "search"
    | "data_package"
    | "message_manager"
    | "manual";

export type DiscoveryDepth = "fast" | "deep" | "exhaustive";

export type ArchiveFilterTab = "all" | "closed" | "deleted" | "groups";

export type ArchiveSortMode = "recent" | "oldest" | "name";

export type ArchiveViewMode = "stage" | "split";

export interface ArchivedDmEntry {
    channelId: string;
    isGroupDm: boolean;
    // Best display name (never prefixed with "DM: ")
    displayName: string;
    username?: string;
    recipientId?: string;
    recipientAvatar?: string | null;
    groupIcon?: string | null;
    groupMemberCount?: number;
    isDeletedAccount: boolean;
    lastMessageId?: string;
    lastActivityMs: number;
    firstActivityMs?: number;
    lastMessageSnippet?: string;
    discoverySource: DiscoverySource;
    discoveredAtMs: number;
    metadataEnriched?: boolean;
    inaccessible?: boolean;
    hidden?: boolean;
}

export type ScanPhase =
    | "idle"
    | "running"
    | "paused"
    | "rate_limited"
    | "completed"
    | "cancelled"
    | "error";

export interface ScanCoverageRange {
    startMs: number;
    endMs: number;
    depth: DiscoveryDepth;
}

export interface PersistedScanMeta {
    coveredRanges: ScanCoverageRange[];
    lastScanAtMs: number;
    negativeChannelIds: Record<string, number>;
    negativeUserIds: Record<string, number>;
}

export interface ScanOptions {
    depth?: DiscoveryDepth;
    incremental?: boolean;
}

export interface ScanProgressState {
    phase: ScanPhase;
    stageLabel: string;
    requestsSent: number;
    totalEstimatedRequests: number;
    discoveredTotal: number;
    newlyAdded: number;
    deletedAccountsFound: number;
    rateLimitHits: number;
    waitRemainingMs: number;
    skippedCached?: number;
    incremental?: boolean;
    stoppedReason?: string;
    errorMessage?: string;
}

export type ScanProgress = ScanProgressState;

export interface EnrichmentState {
    running: boolean;
    done: number;
    total: number;
}

export interface DiscoverySummary {
    discoveredTotal: number;
    newlyAdded: number;
    deletedAccountsFound: number;
    requestsSent: number;
    skippedCached: number;
    durationMs: number;
    stoppedReason?: string;
}

export interface DataPackageImportResult {
    entries: ArchivedDmEntry[];
    totalFound: number;
    deletedAccountsFound: number;
    groupDmsFound: number;
}

export interface ArchiveCounts {
    all: number;
    deleted: number;
    closed: number;
    groups: number;
    hidden: number;
    unenriched: number;
}

export interface ArchiveUiState {
    collapsed: boolean;
    filterTab: ArchiveFilterTab;
    sortMode: ArchiveSortMode;
    searchOpen: boolean;
    searchQuery: string;
    openingChannelId: string | null;
    workspaceOpen: boolean;
    viewMode: ArchiveViewMode;
    managePopoverOpen: boolean;
    scrollTop: number;
}

export interface ArchiveStoreSnapshot {
    entries: ArchivedDmEntry[];
    entriesVersion: number;
    // Keyed by channelId for O(1) lookup during list rendering
    byId: ReadonlyMap<string, ArchivedDmEntry>;
    // Channel IDs hydrated via GET /channels/{id} during this session
    sessionOpenedIds: ReadonlySet<string>;
    scanMeta: PersistedScanMeta;
    ui: ArchiveUiState;
    scan: ScanProgressState;
    enriching: boolean;
    enrichProgress: { done: number; total: number; } | null;
    hydrated: boolean;
    lastSummary: string | null;
}
