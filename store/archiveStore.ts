/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";
import { localStorage as vencordLocalStorage } from "@utils/localStorage";
import { PrivateChannelSortStore, RelationshipStore, useEffect, useState } from "@webpack/common";

import { getDefaultViewMode, getMaxCachedDms, settings } from "../settings";
import type {
    ArchiveCounts,
    ArchivedDmEntry,
    ArchiveFilterTab,
    ArchiveSortMode,
    ArchiveStoreSnapshot,
    ArchiveUiState,
    ArchiveViewMode,
    DiscoveryDepth,
    DiscoverySource,
    EnrichmentState,
    PersistedScanMeta,
    ScanCoverageRange,
    ScanProgressState,
} from "../types";
import {
    isDeletedAccountUsername,
    isPlaceholderDisplayName,
    stripDmPrefix,
} from "../utils/deletedUser";
import { compareSnowflakes, formatCompactDate, isValidSnowflake, snowflakeToTimestamp } from "../utils/snowflake";

const PERSIST_DEBOUNCE_MS = 500;
const SCAN_EMIT_THROTTLE_MS = 250;
const STORE_VERSION = 2;

const NEGATIVE_CHANNEL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_NEGATIVE_CHANNEL_IDS = 5000;
const NEGATIVE_USER_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_NEGATIVE_USER_IDS = 2000;

const VALID_SOURCES: ReadonlySet<string> = new Set<DiscoverySource>([
    "store",
    "read_state",
    "affinity",
    "search",
    "data_package",
    "message_manager",
    "manual",
]);

const DEPTH_RANK: Record<DiscoveryDepth, number> = {
    fast: 1,
    deep: 2,
    exhaustive: 3,
};

interface PersistedArchiveData {
    version: number;
    entries: ArchivedDmEntry[];
    scanMeta?: PersistedScanMeta;
}

interface WorkspaceStateSlice {
    workspaceOpen: boolean;
    viewMode: ArchiveViewMode;
    managePopoverOpen: boolean;
    scrollTop: number;
    filterTab: ArchiveFilterTab;
    sortMode: ArchiveSortMode;
    searchQuery: string;
}

interface ScanStateSlice {
    scan: ScanProgressState;
    enrich: EnrichmentState;
}

interface IndexedEntryDoc {
    normDisplay: string;
    normUsername: string;
    normSnippet: string;
    channelId: string;
    recipientId: string;
    yearStr: string;
    normDateLabel: string;
    kindTags: string;
    rawNickname: string;
    normNickname: string;
    rawNote: string;
    normNote: string;
}

interface VisibleEntriesCache {
    entriesVersion: number;
    openSetRef: ReadonlySet<string> | null;
    openSetSize: number;
    openIdsKey: string;
    sessionOpenedVersion: number;
    filterTab: ArchiveFilterTab;
    sortMode: ArchiveSortMode;
    searchQuery: string;
    keepClickedInPlace: boolean;
    result: ArchivedDmEntry[];
}

interface CountsCache {
    entriesVersion: number;
    openSetRef: ReadonlySet<string> | null;
    openSetSize: number;
    openIdsKey: string;
    sessionOpenedVersion: number;
    keepClickedInPlace: boolean;
    result: ArchiveCounts;
}

function getStorageKey(userId?: string): string {
    return `vc-dm-archive:${userId || "default"}`;
}

function getMessageManagerStorageKey(userId?: string): string {
    return `vc-mm-discovered-dms:${userId || "default"}`;
}

function createEmptyScanMeta(): PersistedScanMeta {
    return {
        coveredRanges: [],
        lastScanAtMs: 0,
        negativeChannelIds: {},
        negativeUserIds: {},
    };
}

function createInitialUiState(): ArchiveUiState {
    let viewMode: ArchiveViewMode = "stage";
    try {
        viewMode = getDefaultViewMode();
    } catch {
        // Fallback when settings store is unavailable in unit tests
    }
    return {
        collapsed: false,
        filterTab: "all",
        sortMode: "recent",
        searchOpen: false,
        searchQuery: "",
        openingChannelId: null,
        workspaceOpen: false,
        viewMode,
        managePopoverOpen: false,
        scrollTop: 0,
    };
}

function createInitialScanProgress(): ScanProgressState {
    return {
        phase: "idle",
        stageLabel: "",
        requestsSent: 0,
        totalEstimatedRequests: 0,
        discoveredTotal: 0,
        newlyAdded: 0,
        deletedAccountsFound: 0,
        rateLimitHits: 0,
        waitRemainingMs: 0,
    };
}

function createInitialEnrichState(): EnrichmentState {
    return {
        running: false,
        done: 0,
        total: 0,
    };
}

function normalizeSource(source: unknown): DiscoverySource {
    if (typeof source === "string" && VALID_SOURCES.has(source)) {
        return source as DiscoverySource;
    }
    return "store";
}

function normalizeDepth(depth: unknown): DiscoveryDepth | null {
    if (depth === "fast" || depth === "deep" || depth === "exhaustive") {
        return depth;
    }
    return null;
}

function toFiniteNonNegative(value: unknown): number {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? num : 0;
}

function normalizeText(value: string): string {
    return value
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .trim();
}

function pruneNegativeMap(
    source: Record<string, number>,
    ttlMs: number,
    maxEntries: number,
    nowMs: number
): Record<string, number> {
    const kept: Array<[string, number]> = [];
    for (const [id, rawTs] of Object.entries(source)) {
        const ts = Number(rawTs);
        if (!id || !Number.isFinite(ts) || ts <= 0) continue;
        if (nowMs - ts >= ttlMs) continue;
        kept.push([id, ts]);
    }

    if (kept.length > maxEntries) {
        kept.sort((a, b) => b[1] - a[1]);
        kept.length = maxEntries;
    }

    const result: Record<string, number> = {};
    for (const [id, ts] of kept) {
        result[id] = ts;
    }
    return result;
}

function mergeCoveredRanges(ranges: readonly ScanCoverageRange[]): ScanCoverageRange[] {
    const byDepth: Record<DiscoveryDepth, ScanCoverageRange[]> = {
        fast: [],
        deep: [],
        exhaustive: [],
    };

    for (const raw of ranges) {
        if (!raw || typeof raw !== "object") continue;
        const depth = normalizeDepth(raw.depth);
        if (!depth) continue;
        const startMs = Math.floor(Number(raw.startMs));
        const endMs = Math.floor(Number(raw.endMs));
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs || endMs <= 0) {
            continue;
        }
        byDepth[depth].push({ startMs: Math.max(0, startMs), endMs, depth });
    }

    const mergedByDepth: Record<DiscoveryDepth, ScanCoverageRange[]> = {
        fast: [],
        deep: [],
        exhaustive: [],
    };

    for (const depth of ["exhaustive", "deep", "fast"] as const) {
        const list = byDepth[depth];
        if (list.length === 0) continue;
        list.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
        const out: ScanCoverageRange[] = [list[0]];
        for (let i = 1; i < list.length; i++) {
            const next = list[i];
            const prev = out[out.length - 1];
            if (next.startMs <= prev.endMs + 1) {
                if (next.endMs > prev.endMs) {
                    prev.endMs = next.endMs;
                }
            } else {
                out.push(next);
            }
        }
        mergedByDepth[depth] = out;
    }

    const isContainedBy = (target: ScanCoverageRange, supers: readonly ScanCoverageRange[]): boolean => {
        for (const sup of supers) {
            if (sup.startMs <= target.startMs && sup.endMs >= target.endMs) {
                return true;
            }
        }
        return false;
    };

    const finalRanges: ScanCoverageRange[] = [...mergedByDepth.exhaustive];
    for (const range of mergedByDepth.deep) {
        if (!isContainedBy(range, mergedByDepth.exhaustive)) {
            finalRanges.push(range);
        }
    }
    for (const range of mergedByDepth.fast) {
        if (!isContainedBy(range, mergedByDepth.exhaustive) && !isContainedBy(range, mergedByDepth.deep)) {
            finalRanges.push(range);
        }
    }

    finalRanges.sort((a, b) => a.startMs - b.startMs || DEPTH_RANK[b.depth] - DEPTH_RANK[a.depth]);
    return finalRanges;
}

function sanitizeScanMeta(raw: unknown, nowMs: number = Date.now()): PersistedScanMeta {
    if (!raw || typeof raw !== "object") {
        return createEmptyScanMeta();
    }
    const record = raw as Partial<PersistedScanMeta>;
    const coveredRanges = Array.isArray(record.coveredRanges)
        ? mergeCoveredRanges(record.coveredRanges)
        : [];
    const lastScanAtMs = toFiniteNonNegative(record.lastScanAtMs);
    const negativeChannelIds = record.negativeChannelIds && typeof record.negativeChannelIds === "object"
        ? pruneNegativeMap(record.negativeChannelIds, NEGATIVE_CHANNEL_TTL_MS, MAX_NEGATIVE_CHANNEL_IDS, nowMs)
        : {};
    const negativeUserIds = record.negativeUserIds && typeof record.negativeUserIds === "object"
        ? pruneNegativeMap(record.negativeUserIds, NEGATIVE_USER_TTL_MS, MAX_NEGATIVE_USER_IDS, nowMs)
        : {};

    return {
        coveredRanges,
        lastScanAtMs,
        negativeChannelIds,
        negativeUserIds,
    };
}

function cloneScanMeta(meta: PersistedScanMeta): PersistedScanMeta {
    return {
        coveredRanges: meta.coveredRanges.map(r => ({ ...r })),
        lastScanAtMs: meta.lastScanAtMs,
        negativeChannelIds: { ...meta.negativeChannelIds },
        negativeUserIds: { ...meta.negativeUserIds },
    };
}

function areEntriesEqual(a: ArchivedDmEntry, b: ArchivedDmEntry): boolean {
    return (
        a.channelId === b.channelId &&
        a.isGroupDm === b.isGroupDm &&
        a.displayName === b.displayName &&
        a.username === b.username &&
        a.recipientId === b.recipientId &&
        a.recipientAvatar === b.recipientAvatar &&
        a.groupIcon === b.groupIcon &&
        a.groupMemberCount === b.groupMemberCount &&
        a.isDeletedAccount === b.isDeletedAccount &&
        a.lastMessageId === b.lastMessageId &&
        a.lastActivityMs === b.lastActivityMs &&
        a.firstActivityMs === b.firstActivityMs &&
        a.lastMessageSnippet === b.lastMessageSnippet &&
        a.discoverySource === b.discoverySource &&
        a.discoveredAtMs === b.discoveredAtMs &&
        a.metadataEnriched === b.metadataEnriched &&
        a.inaccessible === b.inaccessible &&
        a.hidden === b.hidden
    );
}

// Pure merge helper combining an existing archive entry with incoming metadata
// without downgrading real display names, activity timestamps, or user-hidden flags
export function mergeEntryRecord(
    existing: ArchivedDmEntry | undefined,
    incoming: Partial<ArchivedDmEntry> & { channelId: string; }
): ArchivedDmEntry {
    const channelId = incoming.channelId.trim();
    const incomingEnriched = incoming.metadataEnriched === true;

    const isGroupDm = incomingEnriched && incoming.isGroupDm !== undefined
        ? incoming.isGroupDm
        : Boolean(incoming.isGroupDm ?? existing?.isGroupDm);

    const rawIncomingName = typeof incoming.displayName === "string"
        ? stripDmPrefix(incoming.displayName)
        : "";
    const rawExistingName = typeof existing?.displayName === "string"
        ? stripDmPrefix(existing.displayName)
        : "";

    const incomingNameIsPlaceholder = isPlaceholderDisplayName(rawIncomingName, channelId);
    const existingNameIsPlaceholder = isPlaceholderDisplayName(rawExistingName, channelId);

    const username = incomingEnriched && incoming.username !== undefined
        ? incoming.username.trim() || undefined
        : incoming.username?.trim() || existing?.username;

    const recipientId = incomingEnriched && incoming.recipientId !== undefined
        ? incoming.recipientId.trim() || undefined
        : incoming.recipientId?.trim() || existing?.recipientId;

    const isDeletedAccount = isGroupDm
        ? false
        : incomingEnriched && incoming.isDeletedAccount !== undefined
            ? incoming.isDeletedAccount
            : Boolean(
                existing?.isDeletedAccount ||
                incoming.isDeletedAccount ||
                isDeletedAccountUsername(username) ||
                isDeletedAccountUsername(rawIncomingName)
            );

    let displayName: string;
    if (incomingEnriched && !incomingNameIsPlaceholder) {
        displayName = rawIncomingName;
    } else if (!existingNameIsPlaceholder && rawExistingName) {
        displayName = rawExistingName;
    } else if (!incomingNameIsPlaceholder && rawIncomingName) {
        displayName = rawIncomingName;
    } else if (isDeletedAccount) {
        displayName = "Deleted User";
    } else if (rawExistingName) {
        displayName = rawExistingName;
    } else if (rawIncomingName) {
        displayName = rawIncomingName;
    } else {
        displayName = isGroupDm ? `Group DM (${channelId})` : `DM (${channelId})`;
    }

    let recipientAvatar: string | null | undefined;
    if (incomingEnriched && incoming.recipientAvatar !== undefined) {
        recipientAvatar = incoming.recipientAvatar;
    } else if (typeof incoming.recipientAvatar === "string") {
        recipientAvatar = incoming.recipientAvatar;
    } else if (existing?.recipientAvatar !== undefined) {
        recipientAvatar = existing.recipientAvatar;
    } else if (incoming.recipientAvatar === null) {
        recipientAvatar = null;
    }

    let groupIcon: string | null | undefined;
    if (incomingEnriched && incoming.groupIcon !== undefined) {
        groupIcon = incoming.groupIcon;
    } else if (typeof incoming.groupIcon === "string") {
        groupIcon = incoming.groupIcon;
    } else if (existing?.groupIcon !== undefined) {
        groupIcon = existing.groupIcon;
    } else if (incoming.groupIcon === null) {
        groupIcon = null;
    }

    const incomingMemberCount = typeof incoming.groupMemberCount === "number" && Number.isFinite(incoming.groupMemberCount)
        ? incoming.groupMemberCount
        : undefined;
    const groupMemberCount = incomingEnriched && incomingMemberCount !== undefined
        ? incomingMemberCount
        : incomingMemberCount ?? existing?.groupMemberCount;

    const existingMsgId = existing?.lastMessageId && isValidSnowflake(existing.lastMessageId)
        ? existing.lastMessageId
        : undefined;
    const incomingMsgId = incoming.lastMessageId && isValidSnowflake(incoming.lastMessageId)
        ? incoming.lastMessageId
        : undefined;

    let incomingIsNewer = false;
    let lastMessageId: string | undefined;
    if (existingMsgId && incomingMsgId) {
        const cmp = compareSnowflakes(incomingMsgId, existingMsgId);
        incomingIsNewer = cmp >= 0;
        lastMessageId = incomingIsNewer ? incomingMsgId : existingMsgId;
    } else {
        incomingIsNewer = Boolean(incomingMsgId && !existingMsgId);
        lastMessageId = incomingMsgId ?? existingMsgId;
    }

    const existingActivityMs = toFiniteNonNegative(existing?.lastActivityMs);
    const incomingActivityMs = Math.max(
        toFiniteNonNegative(incoming.lastActivityMs),
        incomingMsgId ? snowflakeToTimestamp(incomingMsgId) : 0
    );
    if (!existingMsgId && !incomingMsgId && incomingActivityMs >= existingActivityMs && incomingActivityMs > 0) {
        incomingIsNewer = true;
    }
    const lastActivityMs = Math.max(existingActivityMs, incomingActivityMs);

    const existingFirstMs = toFiniteNonNegative(existing?.firstActivityMs);
    const incomingFirstMs = toFiniteNonNegative(incoming.firstActivityMs);
    const firstActivityMs = existingFirstMs > 0 && incomingFirstMs > 0
        ? Math.min(existingFirstMs, incomingFirstMs)
        : existingFirstMs || incomingFirstMs || undefined;

    const incomingSnippet = typeof incoming.lastMessageSnippet === "string" && incoming.lastMessageSnippet.trim()
        ? incoming.lastMessageSnippet.trim()
        : undefined;
    const existingSnippet = typeof existing?.lastMessageSnippet === "string" && existing.lastMessageSnippet.trim()
        ? existing.lastMessageSnippet.trim()
        : undefined;
    const lastMessageSnippet = incomingSnippet && (incomingIsNewer || !existingSnippet)
        ? incomingSnippet
        : existingSnippet ?? incomingSnippet;

    const discoverySource = existing?.discoverySource ?? normalizeSource(incoming.discoverySource);
    const discoveredAtMs = toFiniteNonNegative(existing?.discoveredAtMs)
        || toFiniteNonNegative(incoming.discoveredAtMs)
        || Date.now();

    const metadataEnriched = Boolean(existing?.metadataEnriched || incoming.metadataEnriched) || undefined;

    let inaccessible: boolean | undefined;
    if (incoming.inaccessible !== undefined) {
        inaccessible = incoming.inaccessible || undefined;
    } else if (incomingEnriched) {
        inaccessible = undefined;
    } else {
        inaccessible = existing?.inaccessible || undefined;
    }

    const hidden = existing?.hidden ? true : incoming.hidden || undefined;

    const merged: ArchivedDmEntry = {
        channelId,
        isGroupDm,
        displayName,
        isDeletedAccount,
        lastActivityMs,
        discoverySource,
        discoveredAtMs,
    };

    if (username !== undefined) merged.username = username;
    if (recipientId !== undefined) merged.recipientId = recipientId;
    if (recipientAvatar !== undefined) merged.recipientAvatar = recipientAvatar;
    if (groupIcon !== undefined) merged.groupIcon = groupIcon;
    if (groupMemberCount !== undefined) merged.groupMemberCount = groupMemberCount;
    if (lastMessageId !== undefined) merged.lastMessageId = lastMessageId;
    if (firstActivityMs !== undefined) merged.firstActivityMs = firstActivityMs;
    if (lastMessageSnippet !== undefined) merged.lastMessageSnippet = lastMessageSnippet;
    if (metadataEnriched !== undefined) merged.metadataEnriched = metadataEnriched;
    if (inaccessible !== undefined) merged.inaccessible = inaccessible;
    if (hidden !== undefined) merged.hidden = hidden;

    return merged;
}

// Canonical check used across enricher, counts, and UI
export function entryNeedsEnrichment(entry: ArchivedDmEntry): boolean {
    if (entry.inaccessible) return false;
    if (!entry.displayName || isPlaceholderDisplayName(entry.displayName, entry.channelId)) {
        return true;
    }
    if (!entry.lastMessageId) return true;
    if (!entry.isGroupDm && !entry.recipientId) return true;
    return false;
}

// ---------------------------------------------------------------------------
// Normalized multi-token + fuzzy search index
// ---------------------------------------------------------------------------

const searchIndexCache = new WeakMap<ArchivedDmEntry, IndexedEntryDoc>();

function readRelationshipField(recipientId: string | undefined, kind: "nickname" | "note"): string {
    if (!recipientId) return "";
    try {
        const val = kind === "nickname"
            ? RelationshipStore?.getNickname?.(recipientId)
            : RelationshipStore?.getNote?.(recipientId);
        return typeof val === "string" ? val : "";
    } catch {
        return "";
    }
}

function getIndexedDoc(entry: ArchivedDmEntry): IndexedEntryDoc {
    let doc = searchIndexCache.get(entry);
    if (!doc) {
        const yearStr = entry.lastActivityMs > 0
            ? String(new Date(entry.lastActivityMs).getFullYear())
            : "";
        const dateLabel = entry.lastActivityMs > 0
            ? normalizeText(formatCompactDate(entry.lastActivityMs))
            : "";
        const kindTags = entry.isGroupDm
            ? "group groups"
            : entry.isDeletedAccount
                ? "deleted"
                : "closed";

        doc = {
            normDisplay: normalizeText(entry.displayName),
            normUsername: entry.username ? normalizeText(entry.username) : "",
            normSnippet: entry.lastMessageSnippet ? normalizeText(entry.lastMessageSnippet) : "",
            channelId: entry.channelId,
            recipientId: entry.recipientId ?? "",
            yearStr,
            normDateLabel: dateLabel,
            kindTags,
            rawNickname: "",
            normNickname: "",
            rawNote: "",
            normNote: "",
        };
        searchIndexCache.set(entry, doc);
    }

    if (entry.recipientId) {
        const rawNick = readRelationshipField(entry.recipientId, "nickname");
        if (rawNick !== doc.rawNickname) {
            doc.rawNickname = rawNick;
            doc.normNickname = rawNick ? normalizeText(rawNick) : "";
        }
        const rawNote = readRelationshipField(entry.recipientId, "note");
        if (rawNote !== doc.rawNote) {
            doc.rawNote = rawNote;
            doc.normNote = rawNote ? normalizeText(rawNote) : "";
        }
    }

    return doc;
}

function hasWordPrefix(text: string, token: string): boolean {
    let idx = text.indexOf(token);
    while (idx !== -1) {
        if (idx === 0) return true;
        const prev = text.charCodeAt(idx - 1);
        // Space, hyphen, underscore, dot, slash
        if (prev === 32 || prev === 45 || prev === 95 || prev === 46 || prev === 47) {
            return true;
        }
        idx = text.indexOf(token, idx + 1);
    }
    return false;
}

function matchesCompactSubsequence(text: string, token: string): boolean {
    if (token.length < 3 || token.length > text.length) return false;
    let ti = 0;
    let firstIdx = -1;
    let lastIdx = -1;
    for (let i = 0; i < text.length && ti < token.length; i++) {
        if (text.charCodeAt(i) === token.charCodeAt(ti)) {
            if (firstIdx === -1) firstIdx = i;
            lastIdx = i;
            ti++;
        }
    }
    if (ti < token.length) return false;
    return (lastIdx - firstIdx + 1) <= token.length * 3;
}

function scoreTextField(field: string, token: string, allowSubsequence: boolean): number {
    if (!field) return 0;
    if (field === token) return 100;
    if (field.startsWith(token)) return 85;
    if (hasWordPrefix(field, token)) return 70;
    if (field.includes(token)) return 55;
    if (allowSubsequence && matchesCompactSubsequence(field, token)) return 25;
    return 0;
}

function scoreEntryAgainstTokens(entry: ArchivedDmEntry, tokens: readonly string[]): number {
    const doc = getIndexedDoc(entry);
    let total = 0;

    for (const rawToken of tokens) {
        const isHandleToken = rawToken.startsWith("@") && rawToken.length > 1;
        const token = isHandleToken ? rawToken.slice(1) : rawToken;

        let best = 0;
        if (!isHandleToken) {
            best = Math.max(best, scoreTextField(doc.normDisplay, token, true) * 1.3);
        }
        best = Math.max(best, scoreTextField(doc.normUsername, token, true) * 1.25);
        if (!isHandleToken) {
            best = Math.max(best, scoreTextField(doc.normNickname, token, true) * 1.2);
            best = Math.max(best, scoreTextField(doc.channelId, token, false) * 1.1);
            best = Math.max(best, scoreTextField(doc.recipientId, token, false) * 1.1);
            best = Math.max(best, scoreTextField(doc.normNote, token, false) * 0.9);
            best = Math.max(best, scoreTextField(doc.normSnippet, token, false) * 0.85);
            best = Math.max(best, scoreTextField(doc.yearStr, token, false) * 0.8);
            best = Math.max(best, scoreTextField(doc.normDateLabel, token, false) * 0.8);
            best = Math.max(best, scoreTextField(doc.kindTags, token, false) * 0.8);
        }

        if (best <= 0) return 0;
        total += best;
    }

    return total;
}

function compareBySortMode(a: ArchivedDmEntry, b: ArchivedDmEntry, sortMode: ArchiveSortMode): number {
    if (sortMode === "oldest") {
        const aHas = a.lastActivityMs > 0;
        const bHas = b.lastActivityMs > 0;
        if (aHas && !bHas) return -1;
        if (!aHas && bHas) return 1;
        if (aHas && bHas && a.lastActivityMs !== b.lastActivityMs) {
            return a.lastActivityMs - b.lastActivityMs;
        }
        return compareSnowflakes(a.channelId, b.channelId);
    }

    if (sortMode === "name") {
        const cmp = a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" });
        if (cmp !== 0) return cmp;
        return compareSnowflakes(b.channelId, a.channelId);
    }

    if (b.lastActivityMs !== a.lastActivityMs) {
        return b.lastActivityMs - a.lastActivityMs;
    }
    return compareSnowflakes(b.channelId, a.channelId);
}

// Pure selector filtering, scoring, and sorting archived entries
export function filterAndSortArchivedEntries(
    entries: ArchivedDmEntry[],
    openChannelIds: ReadonlySet<string>,
    sessionOpenedIdsSet: ReadonlySet<string>,
    keepClickedInPlace: boolean,
    ui: Pick<ArchiveUiState, "filterTab" | "sortMode" | "searchQuery">
): ArchivedDmEntry[] {
    const normalizedQuery = normalizeText(ui.searchQuery);
    const tokens = normalizedQuery ? normalizedQuery.split(/\s+/).filter(Boolean) : [];
    const { filterTab, sortMode } = ui;

    if (tokens.length === 0) {
        const filtered: ArchivedDmEntry[] = [];
        for (const entry of entries) {
            if (entry.hidden) continue;
            if (openChannelIds.has(entry.channelId) && !(keepClickedInPlace && sessionOpenedIdsSet.has(entry.channelId))) {
                continue;
            }
            if (filterTab === "closed" && (entry.isGroupDm || entry.isDeletedAccount)) continue;
            if (filterTab === "deleted" && !entry.isDeletedAccount) continue;
            if (filterTab === "groups" && !entry.isGroupDm) continue;
            filtered.push(entry);
        }
        filtered.sort((a, b) => compareBySortMode(a, b, sortMode));
        return filtered;
    }

    const scored: Array<{ entry: ArchivedDmEntry; score: number; }> = [];
    for (const entry of entries) {
        if (entry.hidden) continue;
        if (openChannelIds.has(entry.channelId) && !(keepClickedInPlace && sessionOpenedIdsSet.has(entry.channelId))) {
            continue;
        }
        if (filterTab === "closed" && (entry.isGroupDm || entry.isDeletedAccount)) continue;
        if (filterTab === "deleted" && !entry.isDeletedAccount) continue;
        if (filterTab === "groups" && !entry.isGroupDm) continue;

        const score = scoreEntryAgainstTokens(entry, tokens);
        if (score > 0) {
            scored.push({ entry, score });
        }
    }

    scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return compareBySortMode(a.entry, b.entry, sortMode);
    });

    return scored.map(item => item.entry);
}

function selectEntriesForPersistence(entries: ArchivedDmEntry[], maxCached: number): ArchivedDmEntry[] {
    if (entries.length <= maxCached) return entries;

    return [...entries]
        .sort((a, b) => {
            const aHidden = a.hidden ? 1 : 0;
            const bHidden = b.hidden ? 1 : 0;
            if (aHidden !== bHidden) return aHidden - bHidden;

            if (b.lastActivityMs !== a.lastActivityMs) {
                return b.lastActivityMs - a.lastActivityMs;
            }

            const aEnriched = a.metadataEnriched ? 1 : 0;
            const bEnriched = b.metadataEnriched ? 1 : 0;
            if (aEnriched !== bEnriched) return bEnriched - aEnriched;

            return compareSnowflakes(b.channelId, a.channelId);
        })
        .slice(0, maxCached);
}

function loadLegacyMessageManagerEntries(userId: string): Array<Partial<ArchivedDmEntry> & { channelId: string; }> {
    try {
        if (!vencordLocalStorage || typeof vencordLocalStorage.getItem !== "function") return [];
        const raw = vencordLocalStorage.getItem(getMessageManagerStorageKey(userId));
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];

        const results: Array<Partial<ArchivedDmEntry> & { channelId: string; }> = [];
        for (const item of parsed) {
            if (!item || typeof item.id !== "string" || typeof item.name !== "string") continue;
            const channelId = item.id.trim();
            if (!channelId) continue;

            const isGroupDm = Boolean(item.isGroupDm);
            const cleanedName = stripDmPrefix(item.name);
            const isDeletedAccount = !isGroupDm && isDeletedAccountUsername(cleanedName);

            results.push({
                channelId,
                isGroupDm,
                displayName: cleanedName,
                recipientId: typeof item.recipientId === "string" && item.recipientId.trim()
                    ? item.recipientId.trim()
                    : undefined,
                isDeletedAccount,
                lastActivityMs: 0,
                discoverySource: "message_manager",
            });
        }
        return results;
    } catch {
        return [];
    }
}

function parsePersistedData(raw: unknown): { entries: ArchivedDmEntry[]; scanMeta: PersistedScanMeta; } {
    const list = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object" && Array.isArray((raw as PersistedArchiveData).entries)
            ? (raw as PersistedArchiveData).entries
            : [];

    const clean: ArchivedDmEntry[] = [];
    for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const { channelId } = item as Partial<ArchivedDmEntry>;
        if (typeof channelId !== "string" || !channelId.trim()) continue;
        clean.push(mergeEntryRecord(undefined, item as Partial<ArchivedDmEntry> & { channelId: string; }));
    }

    const rawScanMeta = raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as PersistedArchiveData).scanMeta
        : undefined;

    return {
        entries: clean,
        scanMeta: sanitizeScanMeta(rawScanMeta),
    };
}

function computeOpenIdsKey(openChannelIds: ReadonlySet<string>): string {
    if (openChannelIds.size === 0) return "";
    return Array.from(openChannelIds).join(",");
}

// ---------------------------------------------------------------------------
// Module-level reactive store state with structural sharing
// ---------------------------------------------------------------------------

let activeUserId = "default";
let initGeneration = 0;

let entriesById = new Map<string, ArchivedDmEntry>();
let entriesVersion = 0;
let cachedEntriesArray: ArchivedDmEntry[] = [];
let cachedEntriesMap: ReadonlyMap<string, ArchivedDmEntry> = new Map();

let sessionOpenedIds = new Set<string>();
let sessionOpenedVersion = 0;
let cachedSessionOpenedSet: ReadonlySet<string> = new Set();

let scanMetaState: PersistedScanMeta = createEmptyScanMeta();
let uiState: ArchiveUiState = createInitialUiState();
let scanState: ScanProgressState = createInitialScanProgress();
let enrichState: EnrichmentState = createInitialEnrichState();
let hydratedState = false;
let lastSummaryState: string | null = null;

let currentWorkspaceSlice: WorkspaceStateSlice = buildWorkspaceSlice();
let currentScanSlice: ScanStateSlice = buildScanSlice();
let currentSnapshot: ArchiveStoreSnapshot = buildSnapshot();

const listeners = new Set<() => void>();
const sidebarUpdaters = new Set<() => void>();

let visibleCache: VisibleEntriesCache | null = null;
let countsCache: CountsCache | null = null;

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistDirty = false;
let persistChain: Promise<void> = Promise.resolve();

let scanEmitTimer: ReturnType<typeof setTimeout> | null = null;

function rebuildEntriesCache(): void {
    entriesVersion++;
    cachedEntriesMap = new Map(entriesById);
    cachedEntriesArray = Array.from(entriesById.values());
    visibleCache = null;
    countsCache = null;
}

function rebuildSessionOpenedCache(): void {
    sessionOpenedVersion++;
    cachedSessionOpenedSet = new Set(sessionOpenedIds);
    visibleCache = null;
    countsCache = null;
}

function buildWorkspaceSlice(): WorkspaceStateSlice {
    return {
        workspaceOpen: uiState.workspaceOpen,
        viewMode: uiState.viewMode,
        managePopoverOpen: uiState.managePopoverOpen,
        scrollTop: uiState.scrollTop,
        filterTab: uiState.filterTab,
        sortMode: uiState.sortMode,
        searchQuery: uiState.searchQuery,
    };
}

function buildScanSlice(): ScanStateSlice {
    return {
        scan: { ...scanState },
        enrich: { ...enrichState },
    };
}

function buildSnapshot(): ArchiveStoreSnapshot {
    return {
        entries: cachedEntriesArray,
        entriesVersion,
        byId: cachedEntriesMap,
        sessionOpenedIds: cachedSessionOpenedSet,
        scanMeta: scanMetaState,
        ui: { ...uiState },
        scan: currentScanSlice.scan,
        enriching: enrichState.running,
        enrichProgress: enrichState.running
            ? { done: enrichState.done, total: enrichState.total }
            : null,
        hydrated: hydratedState,
        lastSummary: lastSummaryState,
    };
}

function isActiveScanPhase(phase: ScanProgressState["phase"]): boolean {
    return phase === "running" || phase === "rate_limited";
}

function clearPendingScanEmit(): void {
    if (scanEmitTimer != null) {
        clearTimeout(scanEmitTimer);
        scanEmitTimer = null;
    }
}

function notifyListeners(affectsSidebar: boolean): void {
    for (const listener of listeners) {
        try {
            listener();
        } catch {
            // Keep notifying remaining listeners
        }
    }
    if (affectsSidebar) {
        for (const updater of sidebarUpdaters) {
            try {
                updater();
            } catch {
                // Guard against unmounted updater errors
            }
        }
    }
}

function commitSnapshot(affectsSidebar: boolean): void {
    currentSnapshot = buildSnapshot();
    notifyListeners(affectsSidebar);
}

function scheduleThrottledScanCommit(): void {
    if (scanEmitTimer != null) return;
    scanEmitTimer = setTimeout(() => {
        scanEmitTimer = null;
        commitSnapshot(true);
    }, SCAN_EMIT_THROTTLE_MS);
}

function schedulePersistence(): void {
    persistDirty = true;
    if (persistTimer != null) return;
    persistTimer = setTimeout(() => {
        persistTimer = null;
        void flushArchivePersistence();
    }, PERSIST_DEBOUNCE_MS);
}

function writePayloadToDataStore(
    key: string,
    entries: ArchivedDmEntry[],
    meta: PersistedScanMeta
): Promise<void> {
    let maxCached = 10000;
    try {
        maxCached = getMaxCachedDms();
    } catch {
        // Fallback when settings store is unavailable in unit tests
    }
    const capped = selectEntriesForPersistence(entries, maxCached);
    const prunedMeta = sanitizeScanMeta(meta);
    const payload: PersistedArchiveData = {
        version: STORE_VERSION,
        entries: capped,
        scanMeta: prunedMeta,
    };

    const run = persistChain.then(() =>
        DataStore.set(key, payload).catch(() => {
            // Ignore IndexedDB quota / restricted environment errors
        })
    );
    persistChain = run;
    return run;
}

export async function flushArchivePersistence(): Promise<void> {
    if (persistTimer != null) {
        clearTimeout(persistTimer);
        persistTimer = null;
    }

    if (!persistDirty) {
        return persistChain;
    }

    persistDirty = false;
    const key = getStorageKey(activeUserId);
    const snapshotEntries = cachedEntriesArray;
    const metaCopy = cloneScanMeta(scanMetaState);
    return writePayloadToDataStore(key, snapshotEntries, metaCopy);
}

export async function initArchiveStore(userId: string): Promise<void> {
    const targetUserId = userId?.trim() || "default";
    const generation = ++initGeneration;

    clearPendingScanEmit();

    if (persistDirty || persistTimer != null) {
        await flushArchivePersistence();
    }
    if (generation !== initGeneration) return;

    if (targetUserId !== activeUserId) {
        activeUserId = targetUserId;
        entriesById = new Map();
        rebuildEntriesCache();
        sessionOpenedIds = new Set();
        rebuildSessionOpenedCache();
        scanMetaState = createEmptyScanMeta();
        uiState = createInitialUiState();
        scanState = createInitialScanProgress();
        enrichState = createInitialEnrichState();
        currentWorkspaceSlice = buildWorkspaceSlice();
        currentScanSlice = buildScanSlice();
        lastSummaryState = null;
    }

    hydratedState = false;
    commitSnapshot(true);

    let persistedEntries: ArchivedDmEntry[] = [];
    let persistedScanMeta: PersistedScanMeta = createEmptyScanMeta();
    try {
        const stored = await DataStore.get<PersistedArchiveData | ArchivedDmEntry[]>(getStorageKey(targetUserId));
        const parsed = parsePersistedData(stored);
        persistedEntries = parsed.entries;
        persistedScanMeta = parsed.scanMeta;
    } catch {
        persistedEntries = [];
        persistedScanMeta = createEmptyScanMeta();
    }

    if (generation !== initGeneration) return;

    // Preserve any entries already merged in memory while IndexedDB was loading
    const inMemoryEntries = Array.from(entriesById.values());
    const nextMap = new Map<string, ArchivedDmEntry>();

    for (const entry of persistedEntries) {
        nextMap.set(entry.channelId, entry);
    }

    let needsPersist = false;
    for (const entry of inMemoryEntries) {
        const existing = nextMap.get(entry.channelId);
        const merged = mergeEntryRecord(existing, entry);
        if (!existing || !areEntriesEqual(existing, merged)) {
            needsPersist = true;
        }
        nextMap.set(merged.channelId, merged);
    }

    // Gate MessageManager migration strictly on autoSeedFromLocalStores
    let shouldSeedLocal = true;
    try {
        shouldSeedLocal = Boolean(settings.store.autoSeedFromLocalStores);
    } catch {
        shouldSeedLocal = true;
    }

    if (shouldSeedLocal) {
        const mmEntries = loadLegacyMessageManagerEntries(targetUserId);
        for (const item of mmEntries) {
            const channelId = item.channelId.trim();
            if (!channelId) continue;
            const existing = nextMap.get(channelId);
            const merged = mergeEntryRecord(existing, { ...item, channelId });
            if (!existing || !areEntriesEqual(existing, merged)) {
                needsPersist = true;
            }
            nextMap.set(channelId, merged);
        }
    }

    // Merge any in-memory scanMeta updates made during async load
    scanMetaState = sanitizeScanMeta({
        coveredRanges: [...persistedScanMeta.coveredRanges, ...scanMetaState.coveredRanges],
        lastScanAtMs: Math.max(persistedScanMeta.lastScanAtMs, scanMetaState.lastScanAtMs),
        negativeChannelIds: { ...persistedScanMeta.negativeChannelIds, ...scanMetaState.negativeChannelIds },
        negativeUserIds: { ...persistedScanMeta.negativeUserIds, ...scanMetaState.negativeUserIds },
    });

    entriesById = nextMap;
    rebuildEntriesCache();
    hydratedState = true;
    commitSnapshot(true);

    if (needsPersist) {
        schedulePersistence();
    }
}

export function disposeArchiveStore(): void {
    initGeneration++;
    clearPendingScanEmit();
    sidebarUpdaters.clear();
    if (persistDirty || persistTimer != null) {
        void flushArchivePersistence();
    }
}

export async function resetArchiveStore(): Promise<void> {
    clearPendingScanEmit();
    if (persistTimer != null) {
        clearTimeout(persistTimer);
        persistTimer = null;
    }
    persistDirty = false;

    entriesById = new Map();
    rebuildEntriesCache();
    sessionOpenedIds = new Set();
    rebuildSessionOpenedCache();
    scanMetaState = createEmptyScanMeta();
    uiState = createInitialUiState();
    scanState = createInitialScanProgress();
    enrichState = createInitialEnrichState();
    currentWorkspaceSlice = buildWorkspaceSlice();
    currentScanSlice = buildScanSlice();
    lastSummaryState = null;

    commitSnapshot(true);

    const key = getStorageKey(activeUserId);
    const emptyPayload: PersistedArchiveData = {
        version: STORE_VERSION,
        entries: [],
        scanMeta: createEmptyScanMeta(),
    };
    const run = persistChain.then(() =>
        DataStore.set(key, emptyPayload).catch(() => {
            // Ignore IndexedDB errors on reset
        })
    );
    persistChain = run;
    await run;
}

export function mergeDiscoveredEntries(
    partials: Array<Partial<ArchivedDmEntry> & { channelId: string; }>,
    opts?: { immediate?: boolean; }
): number {
    if (!Array.isArray(partials) || partials.length === 0) return 0;

    let newlyAdded = 0;
    let changed = false;

    for (const item of partials) {
        if (!item || typeof item.channelId !== "string") continue;
        const channelId = item.channelId.trim();
        if (!channelId) continue;

        const existing = entriesById.get(channelId);
        const merged = mergeEntryRecord(existing, { ...item, channelId });

        if (!existing) {
            entriesById.set(channelId, merged);
            newlyAdded++;
            changed = true;
        } else if (!areEntriesEqual(existing, merged)) {
            entriesById.set(channelId, merged);
            changed = true;
        }
    }

    if (changed) {
        rebuildEntriesCache();
        schedulePersistence();

        if (opts?.immediate || !isActiveScanPhase(scanState.phase)) {
            clearPendingScanEmit();
            commitSnapshot(true);
        } else {
            currentSnapshot = buildSnapshot();
            scheduleThrottledScanCommit();
        }
    }

    return newlyAdded;
}

export function setEntryHidden(channelId: string, hidden: boolean): void {
    const id = channelId.trim();
    const existing = entriesById.get(id);
    if (!existing) return;

    const nextHidden = hidden || undefined;
    if (existing.hidden === nextHidden) return;

    const updated: ArchivedDmEntry = { ...existing };
    if (nextHidden) {
        updated.hidden = true;
    } else {
        delete updated.hidden;
    }

    entriesById.set(id, updated);
    rebuildEntriesCache();
    schedulePersistence();
    commitSnapshot(true);
}

export function unhideAllEntries(): number {
    let count = 0;
    for (const [id, entry] of entriesById) {
        if (!entry.hidden) continue;
        const updated: ArchivedDmEntry = { ...entry };
        delete updated.hidden;
        entriesById.set(id, updated);
        count++;
    }

    if (count > 0) {
        rebuildEntriesCache();
        schedulePersistence();
        commitSnapshot(true);
    }

    return count;
}

export function markEntryInaccessible(channelId: string, inaccessible = true): void {
    const id = channelId.trim();
    const existing = entriesById.get(id);
    if (!existing) return;

    const nextInaccessible = inaccessible || undefined;
    if (existing.inaccessible === nextInaccessible) return;

    const updated: ArchivedDmEntry = { ...existing };
    if (nextInaccessible) {
        updated.inaccessible = true;
    } else {
        delete updated.inaccessible;
    }

    entriesById.set(id, updated);
    rebuildEntriesCache();
    schedulePersistence();
    commitSnapshot(true);
}

export function markSessionOpened(channelId: string): void {
    const id = channelId.trim();
    if (!id || sessionOpenedIds.has(id)) return;
    sessionOpenedIds.add(id);
    rebuildSessionOpenedCache();
    commitSnapshot(true);
}

export function unmarkSessionOpened(channelId: string): void {
    const id = channelId.trim();
    if (!id || !sessionOpenedIds.delete(id)) return;
    rebuildSessionOpenedCache();
    commitSnapshot(true);
}

export function setOpeningChannelId(channelId: string | null): void {
    const next = channelId?.trim() || null;
    if (uiState.openingChannelId === next) return;
    uiState = { ...uiState, openingChannelId: next };
    commitSnapshot(false);
}

// ---------------------------------------------------------------------------
// Scan metadata (incremental watermarks & negative caches)
// ---------------------------------------------------------------------------

export function getScanMeta(): PersistedScanMeta {
    return cloneScanMeta(scanMetaState);
}

export function recordCoveredRange(range: ScanCoverageRange): void {
    const depth = normalizeDepth(range?.depth);
    if (!depth) return;
    const startMs = Math.floor(Number(range.startMs));
    const endMs = Math.floor(Number(range.endMs));
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs || endMs <= 0) {
        return;
    }

    scanMetaState = {
        ...scanMetaState,
        coveredRanges: mergeCoveredRanges([...scanMetaState.coveredRanges, { startMs: Math.max(0, startMs), endMs, depth }]),
    };
    currentSnapshot = buildSnapshot();
    schedulePersistence();
}

export function recordNegativeChannelIds(ids: Iterable<string>): void {
    const nowMs = Date.now();
    let added = false;
    const nextMap: Record<string, number> = { ...scanMetaState.negativeChannelIds };

    for (const rawId of ids) {
        if (typeof rawId !== "string") continue;
        const id = rawId.trim();
        if (!id) continue;
        nextMap[id] = nowMs;
        added = true;
    }

    if (!added) return;

    scanMetaState = {
        ...scanMetaState,
        negativeChannelIds: pruneNegativeMap(nextMap, NEGATIVE_CHANNEL_TTL_MS, MAX_NEGATIVE_CHANNEL_IDS, nowMs),
    };
    currentSnapshot = buildSnapshot();
    schedulePersistence();
}

export function recordNegativeUserIds(ids: Iterable<string>): void {
    const nowMs = Date.now();
    let added = false;
    const nextMap: Record<string, number> = { ...scanMetaState.negativeUserIds };

    for (const rawId of ids) {
        if (typeof rawId !== "string") continue;
        const id = rawId.trim();
        if (!id) continue;
        nextMap[id] = nowMs;
        added = true;
    }

    if (!added) return;

    scanMetaState = {
        ...scanMetaState,
        negativeUserIds: pruneNegativeMap(nextMap, NEGATIVE_USER_TTL_MS, MAX_NEGATIVE_USER_IDS, nowMs),
    };
    currentSnapshot = buildSnapshot();
    schedulePersistence();
}

export function setLastScanAtMs(ts: number): void {
    const nextTs = toFiniteNonNegative(ts);
    if (scanMetaState.lastScanAtMs === nextTs) return;
    scanMetaState = {
        ...scanMetaState,
        lastScanAtMs: nextTs,
    };
    currentSnapshot = buildSnapshot();
    schedulePersistence();
}

export function clearScanMeta(): void {
    scanMetaState = createEmptyScanMeta();
    schedulePersistence();
    commitSnapshot(false);
}

// ---------------------------------------------------------------------------
// Scan, enrichment, and UI state mutations
// ---------------------------------------------------------------------------

export function setScanProgress(progress: ScanProgressState): void {
    const prevPhase = scanState.phase;
    const prevDiscovered = scanState.discoveredTotal;
    scanState = { ...scanState, ...progress };
    currentScanSlice = buildScanSlice();

    const exitedActiveScan = isActiveScanPhase(prevPhase) && !isActiveScanPhase(scanState.phase);
    const hadPendingScanEmit = scanEmitTimer != null;
    if (exitedActiveScan && hadPendingScanEmit) {
        clearPendingScanEmit();
    }

    const affectsSidebar = exitedActiveScan
        || scanState.phase !== prevPhase
        || scanState.discoveredTotal !== prevDiscovered;
    commitSnapshot(affectsSidebar);
}

export function setEnrichState(state: EnrichmentState): void {
    const prevRunning = enrichState.running;
    enrichState = {
        running: Boolean(state.running),
        done: toFiniteNonNegative(state.done),
        total: toFiniteNonNegative(state.total),
    };
    currentScanSlice = buildScanSlice();
    commitSnapshot(prevRunning !== enrichState.running);
}

export function setLastSummary(summary: string | null): void {
    if (lastSummaryState === summary) return;
    lastSummaryState = summary;
    commitSnapshot(false);
}

function updateWorkspaceUi(patch: Partial<ArchiveUiState>, affectsSidebar: boolean): void {
    const next: ArchiveUiState = { ...uiState, ...patch };
    if (
        next.collapsed === uiState.collapsed &&
        next.filterTab === uiState.filterTab &&
        next.sortMode === uiState.sortMode &&
        next.searchOpen === uiState.searchOpen &&
        next.searchQuery === uiState.searchQuery &&
        next.openingChannelId === uiState.openingChannelId &&
        next.workspaceOpen === uiState.workspaceOpen &&
        next.viewMode === uiState.viewMode &&
        next.managePopoverOpen === uiState.managePopoverOpen &&
        next.scrollTop === uiState.scrollTop
    ) {
        return;
    }

    const workspaceChanged =
        next.workspaceOpen !== uiState.workspaceOpen ||
        next.viewMode !== uiState.viewMode ||
        next.managePopoverOpen !== uiState.managePopoverOpen ||
        next.filterTab !== uiState.filterTab ||
        next.sortMode !== uiState.sortMode ||
        next.searchQuery !== uiState.searchQuery;

    uiState = next;
    if (workspaceChanged) {
        currentWorkspaceSlice = buildWorkspaceSlice();
    }
    commitSnapshot(affectsSidebar);
}

export function setCollapsed(collapsed: boolean): void {
    updateWorkspaceUi({ collapsed: Boolean(collapsed) }, true);
}

export function setFilterTab(tab: ArchiveFilterTab): void {
    updateWorkspaceUi({ filterTab: tab }, true);
}

export function setSortMode(mode: ArchiveSortMode): void {
    updateWorkspaceUi({ sortMode: mode }, true);
}

export function setSearchQuery(query: string): void {
    updateWorkspaceUi({ searchQuery: query }, false);
}

export function openArchiveWorkspace(opts?: {
    viewMode?: ArchiveViewMode;
    openManage?: boolean;
    filterTab?: ArchiveFilterTab;
}): void {
    const patch: Partial<ArchiveUiState> = {
        workspaceOpen: true,
    };
    if (opts?.viewMode !== undefined) {
        patch.viewMode = opts.viewMode;
    }
    if (opts?.openManage !== undefined) {
        patch.managePopoverOpen = opts.openManage;
    }
    if (opts?.filterTab !== undefined) {
        patch.filterTab = opts.filterTab;
    }
    updateWorkspaceUi(patch, true);
}

export function closeArchiveWorkspace(): void {
    updateWorkspaceUi({ workspaceOpen: false, managePopoverOpen: false }, true);
}

export function toggleArchiveWorkspace(): void {
    if (uiState.workspaceOpen) {
        closeArchiveWorkspace();
    } else {
        openArchiveWorkspace();
    }
}

export function setArchiveViewMode(mode: ArchiveViewMode): void {
    updateWorkspaceUi({ viewMode: mode }, true);
}

export function setManagePopoverOpen(open: boolean): void {
    updateWorkspaceUi({ managePopoverOpen: Boolean(open) }, false);
}

export function setArchiveScrollTop(scrollTop: number): void {
    const nextTop = Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0;
    if (uiState.scrollTop === nextTop) return;
    uiState = { ...uiState, scrollTop: nextTop };
    currentWorkspaceSlice = { ...currentWorkspaceSlice, scrollTop: nextTop };
    currentSnapshot = buildSnapshot();
}

// ---------------------------------------------------------------------------
// Selectors, open DM helper, and React hooks
// ---------------------------------------------------------------------------

export function getArchiveSnapshot(): ArchiveStoreSnapshot {
    return currentSnapshot;
}

export function getVisibleArchiveEntries(
    openChannelIds: ReadonlySet<string>,
    keepClickedInPlace: boolean
): ArchivedDmEntry[] {
    if (
        visibleCache &&
        visibleCache.entriesVersion === entriesVersion &&
        visibleCache.sessionOpenedVersion === sessionOpenedVersion &&
        visibleCache.filterTab === uiState.filterTab &&
        visibleCache.sortMode === uiState.sortMode &&
        visibleCache.searchQuery === uiState.searchQuery &&
        visibleCache.keepClickedInPlace === keepClickedInPlace &&
        visibleCache.openSetRef === openChannelIds &&
        visibleCache.openSetSize === openChannelIds.size
    ) {
        return visibleCache.result;
    }

    const openIdsKey = computeOpenIdsKey(openChannelIds);
    if (
        visibleCache &&
        visibleCache.entriesVersion === entriesVersion &&
        visibleCache.sessionOpenedVersion === sessionOpenedVersion &&
        visibleCache.filterTab === uiState.filterTab &&
        visibleCache.sortMode === uiState.sortMode &&
        visibleCache.searchQuery === uiState.searchQuery &&
        visibleCache.keepClickedInPlace === keepClickedInPlace &&
        visibleCache.openIdsKey === openIdsKey
    ) {
        visibleCache.openSetRef = openChannelIds;
        visibleCache.openSetSize = openChannelIds.size;
        return visibleCache.result;
    }

    const result = filterAndSortArchivedEntries(
        cachedEntriesArray,
        openChannelIds,
        sessionOpenedIds,
        keepClickedInPlace,
        uiState
    );

    visibleCache = {
        entriesVersion,
        openSetRef: openChannelIds,
        openSetSize: openChannelIds.size,
        openIdsKey,
        sessionOpenedVersion,
        filterTab: uiState.filterTab,
        sortMode: uiState.sortMode,
        searchQuery: uiState.searchQuery,
        keepClickedInPlace,
        result,
    };

    return result;
}

export function getVisibleSidebarEntries(
    openChannelIds: ReadonlySet<string>,
    keepClickedInPlace: boolean
): ArchivedDmEntry[] {
    return getVisibleArchiveEntries(openChannelIds, keepClickedInPlace);
}

export function getArchiveCounts(
    openChannelIds: ReadonlySet<string>,
    keepClickedInPlace: boolean
): ArchiveCounts {
    if (
        countsCache &&
        countsCache.entriesVersion === entriesVersion &&
        countsCache.sessionOpenedVersion === sessionOpenedVersion &&
        countsCache.keepClickedInPlace === keepClickedInPlace &&
        countsCache.openSetRef === openChannelIds &&
        countsCache.openSetSize === openChannelIds.size
    ) {
        return countsCache.result;
    }

    const openIdsKey = computeOpenIdsKey(openChannelIds);
    if (
        countsCache &&
        countsCache.entriesVersion === entriesVersion &&
        countsCache.sessionOpenedVersion === sessionOpenedVersion &&
        countsCache.keepClickedInPlace === keepClickedInPlace &&
        countsCache.openIdsKey === openIdsKey
    ) {
        countsCache.openSetRef = openChannelIds;
        countsCache.openSetSize = openChannelIds.size;
        return countsCache.result;
    }

    let all = 0;
    let deleted = 0;
    let closed = 0;
    let groups = 0;
    let hidden = 0;
    let unenriched = 0;

    for (const entry of cachedEntriesArray) {
        if (entry.hidden) {
            hidden++;
            continue;
        }

        if (openChannelIds.has(entry.channelId) && !(keepClickedInPlace && sessionOpenedIds.has(entry.channelId))) {
            continue;
        }

        all++;
        if (entry.isGroupDm) {
            groups++;
        } else if (entry.isDeletedAccount) {
            deleted++;
        } else {
            closed++;
        }

        if (entryNeedsEnrichment(entry)) {
            unenriched++;
        }
    }

    const result: ArchiveCounts = { all, deleted, closed, groups, hidden, unenriched };
    countsCache = {
        entriesVersion,
        openSetRef: openChannelIds,
        openSetSize: openChannelIds.size,
        openIdsKey,
        sessionOpenedVersion,
        keepClickedInPlace,
        result,
    };

    return result;
}

// Reads PrivateChannelSortStore directly so PinDMs-stripped channels are still treated as open
export function getOpenDmChannelIdSet(): Set<string> {
    const openIds = new Set<string>();
    try {
        const rawIds = PrivateChannelSortStore?.getPrivateChannelIds?.();
        if (Array.isArray(rawIds)) {
            let keepInPlace = true;
            try {
                keepInPlace = Boolean(settings.store.keepClickedInPlace);
            } catch {
                keepInPlace = true;
            }
            for (const id of rawIds) {
                if (!id) continue;
                if (keepInPlace && sessionOpenedIds.has(id)) continue;
                openIds.add(id);
            }
        }
    } catch {
        // Ignore store access errors outside Discord runtime
    }
    return openIds;
}

export function registerSidebarUpdater(fn: (() => void) | null): () => void {
    if (!fn) return () => {};
    sidebarUpdaters.add(fn);
    return () => {
        sidebarUpdaters.delete(fn);
    };
}

function subscribeArchive(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function useArchiveSnapshot(): ArchiveStoreSnapshot {
    const [snap, setSnap] = useState<ArchiveStoreSnapshot>(() => currentSnapshot);

    useEffect(() => {
        setSnap(currentSnapshot);
        return subscribeArchive(() => {
            setSnap(currentSnapshot);
        });
    }, []);

    return snap;
}

export function useOpeningChannelId(): string | null {
    const [openingId, setOpeningId] = useState<string | null>(() => uiState.openingChannelId);

    useEffect(() => {
        setOpeningId(uiState.openingChannelId);
        return subscribeArchive(() => {
            setOpeningId(prev => (prev === uiState.openingChannelId ? prev : uiState.openingChannelId));
        });
    }, []);

    return openingId;
}

export function useWorkspaceState(): WorkspaceStateSlice {
    const [workspace, setWorkspace] = useState<WorkspaceStateSlice>(() => currentWorkspaceSlice);

    useEffect(() => {
        setWorkspace(currentWorkspaceSlice);
        return subscribeArchive(() => {
            setWorkspace(prev => (prev === currentWorkspaceSlice ? prev : currentWorkspaceSlice));
        });
    }, []);

    return workspace;
}

export function useScanState(): ScanStateSlice {
    const [scanSlice, setScanSlice] = useState<ScanStateSlice>(() => currentScanSlice);

    useEffect(() => {
        setScanSlice(currentScanSlice);
        return subscribeArchive(() => {
            setScanSlice(prev => (prev === currentScanSlice ? prev : currentScanSlice));
        });
    }, []);

    return scanSlice;
}
