/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChannelStore, UserStore } from "@webpack/common";

import type { ArchivedDmEntry, DiscoveryDepth, ScanCoverageRange } from "../types";
import {
    extractRawChannelMetadata,
    extractUserDisplayFields,
    isPlaceholderDisplayName,
    truncateSnippet,
} from "../utils/deletedUser";
import {
    compareSnowflakes,
    dateToSnowflake,
    DISCORD_EPOCH,
    isValidSnowflake,
    snowflakeToTimestamp,
} from "../utils/snowflake";

export const SEARCH_TAB_NAMES = ["messages", "links", "media", "files", "pins"] as const;
export type SearchTabName = typeof SEARCH_TAB_NAMES[number];
export type SearchTabProbeStrategy = "unfiltered" | "self_author" | "keyword_fallback";

export interface TimeWindow {
    startMs: number;
    endMs: number;
    depth: number;
    sortOrder?: "asc" | "desc";
    priority?: number;
}

export interface SearchTabInspection {
    entries: Array<Partial<ArchivedDmEntry> & { channelId: string; }>;
    messageCount: number;
    totalResults: number;
    oldestMessageMs: number | null;
    newestMessageMs: number | null;
    uniqueChannelCount: number;
    newChannelCount: number;
}

export interface DepthLimits {
    minWindowMs: number;
    maxRequests: number;
    readStateCap: number;
    label: string;
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const EPOCH_MS = Number(DISCORD_EPOCH);

const DEPTH_RANK: Record<DiscoveryDepth, number> = {
    fast: 1,
    deep: 2,
    exhaustive: 3,
};

const KEYWORD_FALLBACK_FILTERS: ReadonlyArray<Record<string, unknown>> = [
    { content: "i" },
    { has: ["link"] },
    { has: ["image", "video", "sound"] },
    { has: ["file", "embed", "sticker"] },
    { content: "ok" },
];

export function getDepthLimits(depth: DiscoveryDepth): DepthLimits {
    switch (depth) {
        case "exhaustive":
            return {
                minWindowMs: MINUTE_MS,
                maxRequests: 2500,
                readStateCap: 400,
                label: "Exhaustive Scan",
            };
        case "deep":
            return {
                minWindowMs: 6 * HOUR_MS,
                maxRequests: 180,
                readStateCap: 200,
                label: "Deep Scan",
            };
        case "fast":
        default:
            return {
                minWindowMs: 2 * DAY_MS,
                maxRequests: 35,
                readStateCap: 60,
                label: "Fast Sweep",
            };
    }
}

// Subtracts already-covered ranges of >= targetDepth from [startMs, endMs],
// keeping a 24h overlap buffer around lastScanAtMs for incremental safety
export function subtractCoveredRanges(
    startMs: number,
    endMs: number,
    coveredRanges: readonly ScanCoverageRange[],
    targetDepth: DiscoveryDepth,
    lastScanAtMs = 0,
    overlapBufferMs = DAY_MS
): Array<{ startMs: number; endMs: number; }> {
    const boundStart = Math.max(EPOCH_MS, Math.floor(startMs));
    const boundEnd = Math.max(boundStart, Math.floor(endMs));
    if (boundEnd <= boundStart) return [];

    const requiredRank = DEPTH_RANK[targetDepth];
    const cutoffEnd = lastScanAtMs > 0
        ? Math.max(boundStart, Math.floor(lastScanAtMs - overlapBufferMs))
        : boundEnd;

    const qualifying = coveredRanges
        .filter(r =>
            r
            && Number.isFinite(r.startMs)
            && Number.isFinite(r.endMs)
            && r.endMs > r.startMs
            && DEPTH_RANK[r.depth] >= requiredRank
        )
        .map(r => ({
            startMs: Math.max(boundStart, Math.floor(r.startMs)),
            endMs: Math.min(boundEnd, cutoffEnd, Math.floor(r.endMs)),
        }))
        .filter(r => r.endMs > r.startMs)
        .sort((a, b) => a.startMs - b.startMs);

    if (qualifying.length === 0) {
        return [{ startMs: boundStart, endMs: boundEnd }];
    }

    const merged: Array<{ startMs: number; endMs: number; }> = [qualifying[0]];
    for (let i = 1; i < qualifying.length; i++) {
        const cur = qualifying[i];
        const prev = merged[merged.length - 1];
        if (cur.startMs <= prev.endMs + 1) {
            if (cur.endMs > prev.endMs) prev.endMs = cur.endMs;
        } else {
            merged.push(cur);
        }
    }

    const uncovered: Array<{ startMs: number; endMs: number; }> = [];
    let cursor = boundStart;
    for (const cov of merged) {
        if (cov.startMs > cursor) {
            uncovered.push({ startMs: cursor, endMs: cov.startMs - 1 });
        }
        cursor = Math.max(cursor, cov.endMs + 1);
    }
    if (cursor <= boundEnd) {
        uncovered.push({ startMs: cursor, endMs: boundEnd });
    }

    return uncovered;
}

// Partitions a set of uncovered ranges into coarse top-level windows ordered newest -> oldest
export function buildInitialTimelineWindows(
    ranges: ReadonlyArray<{ startMs: number; endMs: number; }>,
    targetPartitions = 5
): TimeWindow[] {
    const clean = ranges
        .filter(r => Number.isFinite(r.startMs) && Number.isFinite(r.endMs) && r.endMs >= r.startMs)
        .map(r => ({
            startMs: Math.max(EPOCH_MS, Math.floor(r.startMs)),
            endMs: Math.max(EPOCH_MS, Math.floor(r.endMs)),
        }))
        .sort((a, b) => a.startMs - b.startMs);

    if (clean.length === 0) return [];

    const totalSpan = clean.reduce((sum, r) => sum + (r.endMs - r.startMs + 1), 0);
    const partitions = Math.max(1, Math.floor(targetPartitions));
    const windows: TimeWindow[] = [];

    for (const range of clean) {
        const span = range.endMs - range.startMs + 1;
        const share = Math.max(1, Math.round((span / Math.max(1, totalSpan)) * partitions));
        const sliceMs = Math.max(1, Math.ceil(span / share));

        let cursor = range.startMs;
        while (cursor <= range.endMs) {
            const winEnd = Math.min(range.endMs, cursor + sliceMs - 1);
            windows.push({
                startMs: cursor,
                endMs: winEnd,
                depth: 0,
                sortOrder: "desc",
                priority: 1000,
            });
            if (winEnd >= range.endMs) break;
            cursor = winEnd + 1;
        }
    }

    windows.sort((a, b) => b.endMs - a.endMs);
    return windows;
}

// Builds a single 5-tab multi-signal probe covering [accountCreatedMs, nowMs]:
// messages (desc), links (asc -> exact oldest DM timestamp), media (desc), files (asc), pins (desc)
export function buildSmartProbeRequestBody(
    accountCreatedMs: number,
    nowMs: number,
    strategy: SearchTabProbeStrategy,
    currentUserId?: string
): Record<string, unknown> {
    const minMs = Math.max(EPOCH_MS, Math.floor(Number.isFinite(accountCreatedMs) ? accountCreatedMs : EPOCH_MS));
    const maxMs = Math.max(minMs, Math.floor(Number.isFinite(nowMs) ? nowMs : Date.now()));
    const minId = dateToSnowflake(minMs);
    const maxId = dateToSnowflake(maxMs);

    const makeBase = (sortOrder: "asc" | "desc", extra?: Record<string, unknown>, fallbackIdx = 0) => {
        const q: Record<string, unknown> = {
            min_id: minId,
            max_id: maxId,
            sort_by: "timestamp",
            sort_order: sortOrder,
            limit: 25,
            ...extra,
        };
        if (strategy === "self_author" && currentUserId) {
            q.author_id = [currentUserId];
        } else if (strategy === "keyword_fallback" && !extra) {
            Object.assign(q, KEYWORD_FALLBACK_FILTERS[fallbackIdx] ?? { content: "a" });
        }
        return q;
    };

    return {
        tabs: {
            messages: makeBase("desc", undefined, 0),
            links: makeBase("asc", undefined, 4),
            media: makeBase("desc", { has: ["image", "video", "file"] }, 2),
            files: makeBase("asc", { has: ["link", "embed"] }, 1),
            pins: makeBase("desc", { pinned: true }, 3),
        },
        track_exact_total_hits: false,
    };
}

// Builds 2 diverse non-text facet requests (10 tabs total) to leapfrog noisy text-only chats
export function buildFacetSweepRequests(
    startMs: number,
    endMs: number,
    strategy: SearchTabProbeStrategy,
    currentUserId?: string
): Array<Record<string, unknown>> {
    const minMs = Math.max(EPOCH_MS, Math.floor(startMs));
    const maxMs = Math.max(minMs, Math.floor(endMs));
    const minId = dateToSnowflake(minMs);
    const maxId = dateToSnowflake(maxMs);

    const buildTab = (sortOrder: "asc" | "desc", filter: Record<string, unknown>) => {
        const q: Record<string, unknown> = {
            min_id: minId,
            max_id: maxId,
            sort_by: "timestamp",
            sort_order: sortOrder,
            limit: 25,
            ...filter,
        };
        if (strategy === "self_author" && currentUserId) {
            q.author_id = [currentUserId];
        }
        return q;
    };

    const req1 = {
        tabs: {
            messages: buildTab("desc", { has: ["file"] }),
            links: buildTab("asc", { has: ["file"] }),
            media: buildTab("asc", { has: ["image"] }),
            files: buildTab("desc", { has: ["link"] }),
            pins: buildTab("asc", { pinned: true }),
        },
        track_exact_total_hits: false,
    };

    const req2 = {
        tabs: {
            messages: buildTab("desc", { has: ["video", "sound"] }),
            links: buildTab("asc", { has: ["video", "sound"] }),
            media: buildTab("desc", { has: ["sticker", "embed"] }),
            files: buildTab("asc", { has: ["sticker", "embed"] }),
            pins: buildTab("desc", { has: ["forward"] }),
        },
        track_exact_total_hits: false,
    };

    return [req1, req2];
}

// Packs up to 5 timeline windows into the 5 search tabs of a single POST request
export function buildSearchTabsRequestBody(
    windows: readonly TimeWindow[],
    strategy: SearchTabProbeStrategy,
    currentUserId?: string
): Record<string, unknown> {
    const tabs: Record<string, Record<string, unknown>> = {};
    const slice = windows.slice(0, SEARCH_TAB_NAMES.length);

    for (let i = 0; i < slice.length; i++) {
        const win = slice[i];
        const tabName = SEARCH_TAB_NAMES[i];
        const minMs = Math.max(EPOCH_MS, Math.floor(win.startMs));
        const maxMs = Math.max(minMs, Math.floor(win.endMs));

        const tabQuery: Record<string, unknown> = {
            min_id: dateToSnowflake(minMs),
            max_id: dateToSnowflake(maxMs),
            sort_by: "timestamp",
            sort_order: win.sortOrder ?? "desc",
            limit: 25,
        };

        if (strategy === "self_author" && currentUserId) {
            tabQuery.author_id = [currentUserId];
        } else if (strategy === "keyword_fallback") {
            Object.assign(tabQuery, KEYWORD_FALLBACK_FILTERS[i] ?? { content: "a" });
        }

        tabs[tabName] = tabQuery;
    }

    return {
        tabs,
        track_exact_total_hits: false,
    };
}

// Plans child windows for an incomplete search window using density-proportional
// splitting (1-way remainder, 2-way, or up to 5-way quinary split), asc/desc flip
// on 1-channel noisy bursts, and novelty-weighted priority scoring
export function planNextWindows(
    window: TimeWindow,
    inspection: SearchTabInspection,
    minWindowMs: number
): TimeWindow[] {
    if (inspection.messageCount <= 0 || inspection.totalResults <= inspection.messageCount) {
        return [];
    }

    const usedOrder = window.sortOrder ?? "desc";
    let remStart = window.startMs;
    let remEnd = window.endMs;

    if (usedOrder === "desc" && inspection.oldestMessageMs !== null) {
        remEnd = Math.min(window.endMs - 1, Math.floor(inspection.oldestMessageMs) - 1);
    } else if (usedOrder === "asc" && inspection.newestMessageMs !== null) {
        remStart = Math.max(window.startMs + 1, Math.floor(inspection.newestMessageMs) + 1);
    }

    const remainingSpan = remEnd - remStart;
    if (remainingSpan <= minWindowMs) {
        return [];
    }

    const remainingHits = Math.max(0, inspection.totalResults - inspection.messageCount);
    const nextDepth = window.depth + 1;
    const isNoisySingleChannel = inspection.uniqueChannelCount <= 1 && inspection.newChannelCount === 0;

    // Novelty-weighted priority: windows yielding new or diverse channels outrank noisy 1-DM bursts
    const spanDays = remainingSpan / DAY_MS;
    const noveltyBoost = inspection.newChannelCount * 120 + Math.min(inspection.uniqueChannelCount, 10) * 20;
    const noisyPenalty = isNoisySingleChannel ? -250 : 0;
    const basePriority = Math.min(400, spanDays) + noveltyBoost + noisyPenalty - nextDepth * 25;

    // Small remainder (<= 25 messages left): single trimmed window finishes it in 1 tab
    if (remainingHits <= 25 || remainingSpan <= minWindowMs * 2) {
        return [{
            startMs: remStart,
            endMs: remEnd,
            depth: nextDepth,
            sortOrder: isNoisySingleChannel ? (usedOrder === "desc" ? "asc" : "desc") : "desc",
            priority: basePriority + 40,
        }];
    }

    // Choose split factor proportional to message density (2-way moderate, up to 5-way dense)
    let splitCount = 2;
    if (remainingHits > 500 && remainingSpan >= minWindowMs * 5) {
        splitCount = 5;
    } else if (remainingHits > 180 && remainingSpan >= minWindowMs * 3) {
        splitCount = 3;
    }

    const maxByMinWindow = Math.max(1, Math.floor(remainingSpan / minWindowMs));
    splitCount = Math.min(splitCount, maxByMinWindow);
    if (splitCount <= 1) {
        return [{
            startMs: remStart,
            endMs: remEnd,
            depth: nextDepth,
            sortOrder: isNoisySingleChannel ? (usedOrder === "desc" ? "asc" : "desc") : "desc",
            priority: basePriority,
        }];
    }

    const children: TimeWindow[] = [];
    const sliceMs = Math.ceil((remainingSpan + 1) / splitCount);
    let cursor = remStart;
    let idx = 0;

    while (cursor <= remEnd) {
        const childEnd = Math.min(remEnd, cursor + sliceMs - 1);
        // Flip sort order on the first child of noisy 1-channel bursts to peek from the opposite edge
        const childOrder: "asc" | "desc" = isNoisySingleChannel && idx === 0
            ? (usedOrder === "desc" ? "asc" : "desc")
            : "desc";
        children.push({
            startMs: cursor,
            endMs: childEnd,
            depth: nextDepth,
            sortOrder: childOrder,
            priority: basePriority + (childOrder !== usedOrder ? 15 : 0),
        });
        if (childEnd >= remEnd) break;
        cursor = childEnd + 1;
        idx++;
    }

    children.reverse();
    return children;
}

function getMessageTimestampMs(msg: any): number | null {
    const idStr = typeof msg?.id === "string" ? msg.id.trim() : msg?.id != null ? String(msg.id) : "";
    if (isValidSnowflake(idStr)) {
        const ts = snowflakeToTimestamp(idStr);
        if (ts > 0) return ts;
    }
    if (typeof msg?.timestamp === "string") {
        const parsed = Date.parse(msg.timestamp);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return null;
}

function extractMessageSnippet(msg: any): string | undefined {
    const direct = truncateSnippet(msg?.content);
    if (direct) return direct;

    const attachments = Array.isArray(msg?.attachments) ? msg.attachments : [];
    if (attachments.length > 0) {
        const firstFile = typeof attachments[0]?.filename === "string" ? attachments[0].filename.trim() : "";
        return truncateSnippet(firstFile ? `[Attachment: ${firstFile}]` : "[Attachment]");
    }

    const embeds = Array.isArray(msg?.embeds) ? msg.embeds : [];
    if (embeds.length > 0) {
        const embedTitle = embeds[0]?.title || embeds[0]?.description;
        return truncateSnippet(embedTitle || "[Embed]");
    }

    return undefined;
}

function applyLocalStoreFallback(
    entry: Partial<ArchivedDmEntry> & { channelId: string; },
    currentUserId?: string
): void {
    if (!isPlaceholderDisplayName(entry.displayName ?? "", entry.channelId) && entry.recipientId) {
        return;
    }

    try {
        const localCh = ChannelStore?.getChannel?.(entry.channelId);
        if (localCh && !localCh.guild_id && (localCh.type === 1 || localCh.type === 3 || localCh.isDM?.() || localCh.isGroupDM?.())) {
            const meta = extractRawChannelMetadata(localCh, currentUserId);
            if (meta) {
                if (isPlaceholderDisplayName(entry.displayName ?? "", entry.channelId) && !isPlaceholderDisplayName(meta.displayName, entry.channelId)) {
                    entry.displayName = meta.displayName;
                }
                entry.isGroupDm = entry.isGroupDm || meta.isGroupDm;
                entry.username = entry.username || meta.username;
                entry.recipientId = entry.recipientId || meta.recipientId;
                if (entry.recipientAvatar === undefined && meta.recipientAvatar !== undefined) {
                    entry.recipientAvatar = meta.recipientAvatar;
                }
                if (entry.groupIcon === undefined && meta.groupIcon !== undefined) {
                    entry.groupIcon = meta.groupIcon;
                }
                if (entry.groupMemberCount === undefined && meta.groupMemberCount !== undefined) {
                    entry.groupMemberCount = meta.groupMemberCount;
                }
                entry.isDeletedAccount = Boolean(entry.isDeletedAccount || meta.isDeletedAccount);
            }
        }

        if (entry.recipientId && !entry.isGroupDm) {
            const liveUser = UserStore?.getUser?.(entry.recipientId);
            if (liveUser) {
                const fields = extractUserDisplayFields(liveUser);
                if (isPlaceholderDisplayName(entry.displayName ?? "", entry.channelId) && fields.displayName) {
                    entry.displayName = fields.displayName;
                }
                entry.username = entry.username || fields.username;
                if (entry.recipientAvatar === undefined && fields.recipientAvatar !== undefined) {
                    entry.recipientAvatar = fields.recipientAvatar;
                }
                entry.isDeletedAccount = Boolean(entry.isDeletedAccount || fields.isDeletedAccount);
            }
        }
    } catch {
        // Ignore store access errors outside Discord runtime
    }
}

// Inspects a single tab payload from POST /users/@me/messages/search/tabs,
// excluding non-DM channels and extracting entries, snippets, and novelty counters
export function inspectSearchTabResult(
    tabData: any,
    currentUserId?: string,
    knownChannelIds?: ReadonlySet<string>
): SearchTabInspection {
    const entryMap = new Map<string, Partial<ArchivedDmEntry> & { channelId: string; }>();
    const nonPrivateIds = new Set<string>();
    const seenMessageChannels = new Set<string>();
    const nowMs = Date.now();

    const rawChannels: any[] = Array.isArray(tabData?.channels) ? tabData.channels : [];
    for (const rawCh of rawChannels) {
        if (!rawCh || typeof rawCh !== "object") continue;
        const chId = typeof rawCh.id === "string" ? rawCh.id.trim() : rawCh.id != null ? String(rawCh.id) : "";
        if (!chId) continue;

        const rawType = rawCh.type;
        const isPrivate = !rawCh.guild_id && (rawType === 1 || rawType === 3 || rawType === "DM" || rawType === "GROUP_DM");
        if (!isPrivate) {
            nonPrivateIds.add(chId);
            continue;
        }

        const normalizedType = rawType === "GROUP_DM" ? 3 : rawType === "DM" ? 1 : rawType;
        const meta = extractRawChannelMetadata(
            normalizedType === rawType ? rawCh : { ...rawCh, type: normalizedType },
            currentUserId
        );
        if (!meta) continue;

        entryMap.set(meta.channelId, {
            ...meta,
            discoverySource: "search",
            discoveredAtMs: nowMs,
        });
    }

    const rawMessageGroups: any[] = Array.isArray(tabData?.messages) ? tabData.messages : [];
    let messageCount = 0;
    let oldestMessageMs: number | null = null;
    let newestMessageMs: number | null = null;

    for (const rawEntry of rawMessageGroups) {
        const group = Array.isArray(rawEntry) ? rawEntry : [rawEntry];
        for (const msg of group) {
            if (!msg || typeof msg !== "object") continue;
            messageCount++;

            const msgIdRaw = typeof msg.id === "string" ? msg.id.trim() : msg.id != null ? String(msg.id) : "";
            const msgId = isValidSnowflake(msgIdRaw) ? msgIdRaw : undefined;
            const msgTs = getMessageTimestampMs(msg);
            if (msgTs !== null) {
                if (oldestMessageMs === null || msgTs < oldestMessageMs) oldestMessageMs = msgTs;
                if (newestMessageMs === null || msgTs > newestMessageMs) newestMessageMs = msgTs;
            }

            const chIdRaw = typeof msg.channel_id === "string"
                ? msg.channel_id.trim()
                : msg.channel_id != null
                    ? String(msg.channel_id)
                    : "";
            if (!chIdRaw || nonPrivateIds.has(chIdRaw)) continue;

            // Skip if ChannelStore explicitly knows this as a guild channel
            try {
                if (ChannelStore?.getChannel?.(chIdRaw)?.guild_id) {
                    nonPrivateIds.add(chIdRaw);
                    continue;
                }
            } catch {
                // Ignore store error
            }

            seenMessageChannels.add(chIdRaw);

            const authorFields = extractUserDisplayFields(msg.author);
            const authorId = authorFields.recipientId ?? "";
            const isPeerAuthor = Boolean(authorId && authorId !== currentUserId);
            const snippet = extractMessageSnippet(msg);

            const existing = entryMap.get(chIdRaw);
            if (!existing) {
                const displayName = isPeerAuthor
                    ? authorFields.displayName || (authorFields.isDeletedAccount ? "Deleted User" : `DM (${chIdRaw})`)
                    : `DM (${chIdRaw})`;

                const nextEntry: Partial<ArchivedDmEntry> & { channelId: string; } = {
                    channelId: chIdRaw,
                    isGroupDm: false,
                    displayName,
                    username: isPeerAuthor ? authorFields.username : undefined,
                    recipientId: isPeerAuthor ? authorId : undefined,
                    recipientAvatar: isPeerAuthor ? authorFields.recipientAvatar : undefined,
                    isDeletedAccount: isPeerAuthor ? authorFields.isDeletedAccount : false,
                    lastMessageId: msgId,
                    lastActivityMs: msgTs ?? 0,
                    firstActivityMs: msgTs ?? undefined,
                    lastMessageSnippet: snippet,
                    discoverySource: "search",
                    discoveredAtMs: nowMs,
                };
                applyLocalStoreFallback(nextEntry, currentUserId);
                entryMap.set(chIdRaw, nextEntry);
                continue;
            }

            const isNewerMsg = Boolean(
                (msgId && (!existing.lastMessageId || compareSnowflakes(msgId, existing.lastMessageId) > 0))
                || (msgTs !== null && (!existing.lastActivityMs || msgTs > existing.lastActivityMs))
            );

            if (msgId && (!existing.lastMessageId || compareSnowflakes(msgId, existing.lastMessageId) > 0)) {
                existing.lastMessageId = msgId;
            }
            if (msgTs !== null) {
                if (!existing.lastActivityMs || msgTs > existing.lastActivityMs) {
                    existing.lastActivityMs = msgTs;
                }
                if (existing.firstActivityMs == null || msgTs < existing.firstActivityMs) {
                    existing.firstActivityMs = msgTs;
                }
            }
            if (snippet && (isNewerMsg || !existing.lastMessageSnippet)) {
                existing.lastMessageSnippet = snippet;
            }

            if (!existing.isGroupDm && isPeerAuthor) {
                if (authorFields.isDeletedAccount) {
                    existing.isDeletedAccount = true;
                }
                if (!existing.recipientId) {
                    existing.recipientId = authorId;
                }
                if (!existing.username && authorFields.username) {
                    existing.username = authorFields.username;
                }
                if (existing.recipientAvatar === undefined && authorFields.recipientAvatar !== undefined) {
                    existing.recipientAvatar = authorFields.recipientAvatar;
                }
                if (isPlaceholderDisplayName(existing.displayName ?? "", chIdRaw)) {
                    if (authorFields.displayName) {
                        existing.displayName = authorFields.displayName;
                    } else if (authorFields.isDeletedAccount) {
                        existing.displayName = "Deleted User";
                    }
                }
            }
        }
    }

    let newChannelCount = 0;
    const entries = Array.from(entryMap.values());
    for (const entry of entries) {
        applyLocalStoreFallback(entry, currentUserId);
        if (knownChannelIds && !knownChannelIds.has(entry.channelId)) {
            newChannelCount++;
        }
    }

    const totalResultsRaw = Number(tabData?.total_results);
    const totalResults = Number.isFinite(totalResultsRaw) ? totalResultsRaw : messageCount;

    return {
        entries,
        messageCount,
        totalResults,
        oldestMessageMs,
        newestMessageMs,
        uniqueChannelCount: Math.max(seenMessageChannels.size, entryMap.size),
        newChannelCount,
    };
}
