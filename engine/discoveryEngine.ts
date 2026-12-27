/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";
import {
    ActiveJoinedThreadsStore,
    ChannelStore,
    DraftStore,
    GuildStore,
    JoinedThreadsStore,
    MessageCache,
    MessageRequestStore,
    PrivateChannelSortStore,
    ReadStateStore,
    RelationshipStore,
    RestAPI,
    UserAffinitiesStore,
    UserGuildSettingsStore,
    UserSettingsProtoStore,
    UserStore,
} from "@webpack/common";

import { getClampedSearchDelayMs, getDefaultScanDepth } from "../settings";
import {
    clearScanMeta,
    flushArchivePersistence,
    getArchiveSnapshot,
    getScanMeta,
    mergeDiscoveredEntries,
    recordCoveredRange,
    recordNegativeChannelIds,
    recordNegativeUserIds,
    setLastScanAtMs,
    setScanProgress,
} from "../store/archiveStore";
import type {
    ArchivedDmEntry,
    DiscoveryDepth,
    DiscoverySource,
    DiscoverySummary,
    ScanOptions,
    ScanProgressState,
} from "../types";
import {
    extractRawChannelMetadata,
    extractUserDisplayFields,
    isPlaceholderDisplayName,
    stripDmPrefix,
    truncateSnippet,
} from "../utils/deletedUser";
import { extractErrorCode, extractHttpStatus, isCaptchaOrAuthBlock } from "../utils/httpErrors";
import {
    createConcurrentReadScheduler,
    createJobAbortedError,
    createReadRateLimiter,
    isJobAbortedError,
    type ReadRateLimiter,
    type ReadRateLimiterHooks,
    runWithConcurrency,
} from "../utils/rateLimiter";
import { isValidSnowflake, parseBulkDiscordIds, snowflakeToTimestamp } from "../utils/snowflake";
import {
    buildFacetSweepRequests,
    buildInitialTimelineWindows,
    buildSearchTabsRequestBody,
    buildSmartProbeRequestBody,
    getDepthLimits,
    inspectSearchTabResult,
    planNextWindows,
    SEARCH_TAB_NAMES,
    type SearchTabProbeStrategy,
    subtractCoveredRanges,
    type TimeWindow,
} from "./dmSearchUtils";

const logger = new Logger("DMArchive");
const FAST_SEARCH_DB_NAME = "VesktopFastSearchDB";
const FAST_SEARCH_DB_TIMEOUT_MS = 500;
const DAY_MS = 86_400_000;

let activeController: AbortController | null = null;
let activeLimiter: ReadRateLimiter | null = null;
let scanRunning = false;

function getCurrentUserId(): string | undefined {
    try {
        return UserStore?.getCurrentUser?.()?.id;
    } catch {
        return undefined;
    }
}

function getRawOpenPrivateChannelIdSet(): Set<string> {
    const ids = new Set<string>();
    try {
        for (const id of PrivateChannelSortStore?.getPrivateChannelIds?.() ?? []) {
            if (id) ids.add(id);
        }
    } catch {
        // Ignore store access errors
    }
    return ids;
}

function isPrivateChannelObject(ch: any): boolean {
    if (!ch || typeof ch !== "object" || ch.guild_id) return false;
    const chType = Number(ch.type);
    return Boolean(ch.isDM?.() || ch.isGroupDM?.() || chType === 1 || chType === 3);
}

function buildActiveJoinedThreadIdSet(): Set<string> {
    const ids = new Set<string>();
    try {
        for (const ch of ActiveJoinedThreadsStore?.computeAllActiveJoinedThreads?.() ?? []) {
            if (ch?.id) ids.add(ch.id);
        }
    } catch {
        // Ignore optional store lookup errors
    }
    return ids;
}

function isKnownGuildOrThreadId(id: string, activeThreadIds?: ReadonlySet<string>): boolean {
    try {
        if (GuildStore?.getGuild?.(id)) return true;
        const basic = ChannelStore?.getBasicChannel?.(id) ?? ChannelStore?.getChannel?.(id);
        if (basic?.guild_id) return true;
        if (JoinedThreadsStore?.hasJoined?.(id)) return true;
        if (activeThreadIds?.has(id)) return true;
    } catch {
        // Ignore optional store lookup errors
    }
    return false;
}

function buildEntryFromStoreChannel(
    ch: any,
    currentUserId: string | undefined,
    source: DiscoverySource,
    knownRecipientId?: string,
    overrideLastMsgId?: string,
    overrideLastTs?: number
): (Partial<ArchivedDmEntry> & { channelId: string; }) | null {
    if (!isPrivateChannelObject(ch)) return null;

    const channelId = typeof ch.id === "string" ? ch.id.trim() : "";
    if (!channelId) return null;

    const isGroupDm = Boolean(ch.isGroupDM?.() || Number(ch.type) === 3);
    const recipients: any[] = Array.isArray(ch.rawRecipients)
        ? ch.rawRecipients
        : Array.isArray(ch.recipients)
            ? ch.recipients
            : [];
    const recipientIds: string[] = Array.isArray(ch.recipients) && typeof ch.recipients[0] === "string"
        ? ch.recipients
        : Array.isArray(ch.recipient_ids)
            ? ch.recipient_ids
            : [];

    const rawLastMsgId = typeof ch.lastMessageId === "string"
        ? ch.lastMessageId.trim()
        : typeof ch.last_message_id === "string"
            ? ch.last_message_id.trim()
            : "";
    const chLastMsgId = isValidSnowflake(rawLastMsgId) ? rawLastMsgId : undefined;
    const validOverrideMsgId = overrideLastMsgId && isValidSnowflake(overrideLastMsgId) ? overrideLastMsgId : undefined;
    const lastMessageId = chLastMsgId ?? validOverrideMsgId;
    const lastActivityMs = Math.max(
        lastMessageId ? snowflakeToTimestamp(lastMessageId) : 0,
        overrideLastTs && Number.isFinite(overrideLastTs) && overrideLastTs > 0 ? overrideLastTs : 0
    );

    if (isGroupDm) {
        const meta = extractRawChannelMetadata(
            {
                id: channelId,
                type: 3,
                name: ch.name,
                icon: ch.icon ?? null,
                recipients,
                recipient_ids: recipientIds,
                last_message_id: lastMessageId,
            },
            currentUserId
        );
        if (!meta) return null;
        return {
            ...meta,
            lastActivityMs: Math.max(meta.lastActivityMs, lastActivityMs),
            discoverySource: source,
            discoveredAtMs: Date.now(),
        };
    }

    const peerRaw = recipients.find(r => r && r.id !== currentUserId) ?? recipients[0];
    const resolvedRecipientId = knownRecipientId
        || ch.getRecipientId?.()
        || (typeof peerRaw?.id === "string" ? peerRaw.id : undefined)
        || recipientIds.find(id => typeof id === "string" && id !== currentUserId)
        || undefined;

    let liveUser: any;
    try {
        liveUser = resolvedRecipientId ? UserStore?.getUser?.(resolvedRecipientId) : undefined;
    } catch {
        liveUser = undefined;
    }

    const liveFields = extractUserDisplayFields(liveUser);
    const rawFields = extractUserDisplayFields(peerRaw);
    const channelName = typeof ch.name === "string" ? stripDmPrefix(ch.name) : "";
    const isDeletedAccount = liveFields.isDeletedAccount || rawFields.isDeletedAccount;

    let displayName = liveFields.displayName || rawFields.displayName || channelName;
    if (!displayName && isDeletedAccount) {
        displayName = "Deleted User";
    }
    if (!displayName) {
        displayName = `DM (${channelId})`;
    }

    return {
        channelId,
        isGroupDm: false,
        displayName,
        username: liveFields.username || rawFields.username,
        recipientId: resolvedRecipientId,
        recipientAvatar: liveFields.recipientAvatar !== undefined ? liveFields.recipientAvatar : rawFields.recipientAvatar,
        isDeletedAccount,
        lastMessageId,
        lastActivityMs,
        discoverySource: source,
        discoveredAtMs: Date.now(),
    };
}

function buildEntryFromRestChannel(
    rawChannel: any,
    currentUserId: string | undefined,
    source: DiscoverySource,
    fallbackRecipientId?: string
): (Partial<ArchivedDmEntry> & { channelId: string; }) | null {
    const meta = extractRawChannelMetadata(rawChannel, currentUserId);
    if (!meta) return null;

    return {
        ...meta,
        recipientId: meta.isGroupDm ? undefined : (meta.recipientId || fallbackRecipientId),
        discoverySource: source,
        discoveredAtMs: Date.now(),
        metadataEnriched: true,
        inaccessible: false,
    };
}

// Collects guaranteed DM channel IDs stored under guildId=null in UserGuildSettingsStore
function collectGuaranteedDmOverrideIds(): string[] {
    const ids = new Set<string>();
    try {
        const overrides = UserGuildSettingsStore?.getChannelOverrides?.(null) ?? {};
        for (const chId of Object.keys(overrides)) {
            if (isValidSnowflake(chId)) ids.add(chId);
        }
    } catch {
        // Ignore store access errors
    }
    try {
        const muted = UserGuildSettingsStore?.getMutedChannels?.(null);
        if (muted) {
            for (const chId of muted) {
                if (isValidSnowflake(chId)) ids.add(chId);
            }
        }
    } catch {
        // Ignore store access errors
    }
    return Array.from(ids);
}

// Collects non-guild channel IDs from Discord's server-synced Frecency proto
function collectFrecencyChannelIds(activeThreadIds?: ReadonlySet<string>): string[] {
    const ids = new Set<string>();
    try {
        const frecency = UserSettingsProtoStore?.frecencyWithoutFetchingLatest?.guildAndChannelFrecency;
        const map = frecency?.guildAndChannels;
        if (map && typeof map === "object") {
            for (const id of Object.keys(map)) {
                if (isValidSnowflake(id) && !isKnownGuildOrThreadId(id, activeThreadIds)) {
                    ids.add(id);
                }
            }
        }
    } catch {
        // Ignore proto store errors
    }
    return Array.from(ids);
}

// Safely peeks into fastSearch's IndexedDB (read-only) without ever creating an empty DB
async function readFastSearchDmEntries(
    currentUserId: string | undefined,
    openIds: ReadonlySet<string>,
    activeThreadIds?: ReadonlySet<string>
): Promise<Array<Partial<ArchivedDmEntry> & { channelId: string; }>> {
    if (typeof indexedDB === "undefined") return [];

    // Guard with indexedDB.databases() so we never instantiate an empty DB if fastSearch isn't present
    try {
        if (typeof indexedDB.databases !== "function") return [];
        const dbs = await indexedDB.databases();
        if (!dbs.some(db => db?.name === FAST_SEARCH_DB_NAME)) return [];
    } catch {
        return [];
    }

    return new Promise(resolve => {
        let settled = false;
        const finish = (entries: Array<Partial<ArchivedDmEntry> & { channelId: string; }>) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(entries);
        };

        const timer = setTimeout(() => finish([]), FAST_SEARCH_DB_TIMEOUT_MS);

        try {
            const req = indexedDB.open(FAST_SEARCH_DB_NAME);
            req.onerror = () => finish([]);
            req.onupgradeneeded = () => {
                // Never create or mutate schema in another plugin's DB
                try {
                    req.transaction?.abort();
                } catch {
                    // Ignore abort errors
                }
                finish([]);
            };
            req.onsuccess = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains("messages")) {
                    db.close();
                    finish([]);
                    return;
                }

                try {
                    const tx = db.transaction("messages", "readonly");
                    const store = tx.objectStore("messages");
                    const getAllReq = store.getAll();

                    getAllReq.onerror = () => {
                        db.close();
                        finish([]);
                    };
                    getAllReq.onsuccess = () => {
                        const rows = Array.isArray(getAllReq.result) ? getAllReq.result : [];
                        const byId = new Map<string, Partial<ArchivedDmEntry> & { channelId: string; }>();
                        const nowMs = Date.now();

                        for (const row of rows) {
                            if (!row || row.guildId) continue;
                            const chId = typeof row.channelId === "string" ? row.channelId.trim() : "";
                            if (!isValidSnowflake(chId) || openIds.has(chId) || isKnownGuildOrThreadId(chId, activeThreadIds)) continue;

                            const ts = typeof row.ts === "number" && Number.isFinite(row.ts) ? row.ts : 0;
                            const msgId = typeof row.id === "string" && isValidSnowflake(row.id) ? row.id : undefined;
                            const authorId = typeof row.authorId === "string" ? row.authorId.trim() : "";
                            const isPeer = Boolean(authorId && authorId !== currentUserId);
                            const authorFields = isPeer
                                ? extractUserDisplayFields({
                                    id: authorId,
                                    username: row.authorUsername,
                                    globalName: row.authorDisplay,
                                    avatar: row.authorAvatar ?? null,
                                })
                                : { displayName: "", isDeletedAccount: false };
                            const snippet = truncateSnippet(row.content);

                            const prev = byId.get(chId);
                            if (!prev) {
                                byId.set(chId, {
                                    channelId: chId,
                                    isGroupDm: false,
                                    displayName: isPeer && authorFields.displayName
                                        ? authorFields.displayName
                                        : `DM (${chId})`,
                                    username: isPeer ? authorFields.username : undefined,
                                    recipientId: isPeer ? authorId : undefined,
                                    recipientAvatar: isPeer ? authorFields.recipientAvatar : undefined,
                                    isDeletedAccount: isPeer ? authorFields.isDeletedAccount : false,
                                    lastMessageId: msgId,
                                    lastActivityMs: ts,
                                    lastMessageSnippet: snippet,
                                    discoverySource: "store",
                                    discoveredAtMs: nowMs,
                                });
                            } else {
                                if (ts > (prev.lastActivityMs ?? 0)) {
                                    prev.lastActivityMs = ts;
                                    if (msgId) prev.lastMessageId = msgId;
                                    if (snippet) prev.lastMessageSnippet = snippet;
                                }
                                if (isPeer) {
                                    if (authorFields.isDeletedAccount) prev.isDeletedAccount = true;
                                    if (!prev.recipientId) prev.recipientId = authorId;
                                    if (!prev.username && authorFields.username) prev.username = authorFields.username;
                                    if (prev.recipientAvatar === undefined && authorFields.recipientAvatar !== undefined) {
                                        prev.recipientAvatar = authorFields.recipientAvatar;
                                    }
                                    if (isPlaceholderDisplayName(prev.displayName ?? "", chId) && authorFields.displayName) {
                                        prev.displayName = authorFields.displayName;
                                    }
                                }
                            }
                        }

                        db.close();
                        finish(Array.from(byId.values()));
                    };
                } catch {
                    db.close();
                    finish([]);
                }
            };
        } catch {
            finish([]);
        }
    });
}

// Phase 0: Async zero-network local cache seeding across all Discord runtime stores
// and optional cross-plugin caches (awaits disk channel hydration first)
export async function seedFromLocalCaches(): Promise<number> {
    try {
        await ChannelStore?.loadAllGuildAndPrivateChannelsFromDisk?.();
    } catch {
        // Disk loader may already be finished or unavailable
    }

    const currentUserId = getCurrentUserId();
    const openIds = getRawOpenPrivateChannelIdSet();
    const activeThreadIds = buildActiveJoinedThreadIdSet();
    const byId = new Map<string, Partial<ArchivedDmEntry> & { channelId: string; }>();

    const upsertLocal = (next: (Partial<ArchivedDmEntry> & { channelId: string; }) | null) => {
        if (!next || !next.channelId || openIds.has(next.channelId)) return;
        const chId = next.channelId;
        const prev = byId.get(chId);
        if (!prev) {
            byId.set(chId, next);
            return;
        }

        const prevPlaceholder = isPlaceholderDisplayName(prev.displayName ?? "", chId);
        const nextPlaceholder = isPlaceholderDisplayName(next.displayName ?? "", chId);
        const nextIsNewer = (next.lastActivityMs ?? 0) > (prev.lastActivityMs ?? 0);

        byId.set(chId, {
            ...prev,
            displayName: prevPlaceholder && !nextPlaceholder ? next.displayName : prev.displayName,
            username: prev.username || next.username,
            recipientId: prev.recipientId || next.recipientId,
            recipientAvatar: prev.recipientAvatar !== undefined ? prev.recipientAvatar : next.recipientAvatar,
            groupIcon: prev.groupIcon !== undefined ? prev.groupIcon : next.groupIcon,
            groupMemberCount: prev.groupMemberCount ?? next.groupMemberCount,
            isDeletedAccount: Boolean(prev.isDeletedAccount || next.isDeletedAccount),
            lastMessageId: nextIsNewer ? next.lastMessageId : prev.lastMessageId ?? next.lastMessageId,
            lastActivityMs: Math.max(prev.lastActivityMs ?? 0, next.lastActivityMs ?? 0),
            lastMessageSnippet: nextIsNewer
                ? (next.lastMessageSnippet || prev.lastMessageSnippet)
                : (prev.lastMessageSnippet || next.lastMessageSnippet),
        });
    };

    const addChannel = (
        ch: any,
        source: DiscoverySource = "store",
        knownRecipientId?: string,
        overrideLastMsgId?: string,
        overrideLastTs?: number
    ) => {
        upsertLocal(buildEntryFromStoreChannel(ch, currentUserId, source, knownRecipientId, overrideLastMsgId, overrideLastTs));
    };

    // 1. ChannelStore private channels & DM user mappings
    try {
        for (const ch of Object.values(ChannelStore?.getMutablePrivateChannels?.() ?? {})) {
            addChannel(ch, "store");
        }
    } catch {
        // Ignore store access errors
    }

    try {
        for (const id of ChannelStore?.getChannelIds?.(null) ?? []) {
            addChannel(ChannelStore?.getChannel?.(id), "store");
        }
    } catch {
        // Ignore store access errors
    }

    try {
        const dmsByUser = ChannelStore?.getMutableDMsByUserIds?.() ?? {};
        for (const [uid, chId] of Object.entries(dmsByUser)) {
            if (chId) {
                addChannel(ChannelStore?.getChannel?.(chId), "store", uid);
            }
        }
    } catch {
        // Ignore store access errors
    }

    try {
        for (const uid of ChannelStore?.getDMUserIds?.() ?? []) {
            const chId = ChannelStore?.getDMFromUserId?.(uid);
            if (chId) {
                addChannel(ChannelStore?.getChannel?.(chId), "store", uid);
            }
        }
    } catch {
        // Ignore store access errors
    }

    // 2. MessageRequestStore
    try {
        for (const id of Array.from(MessageRequestStore?.getMessageRequestChannelIds?.() ?? [])) {
            addChannel(ChannelStore?.getChannel?.(id), "store");
        }
    } catch {
        // Ignore store access errors
    }

    // 3. RelationshipStore + UserAffinitiesStore -> ChannelStore.getDMFromUserId
    const knownUserIds = new Set<string>();
    try {
        for (const uid of RelationshipStore?.getFriendIDs?.() ?? []) knownUserIds.add(uid);
        for (const uid of RelationshipStore?.getBlockedIDs?.() ?? []) knownUserIds.add(uid);
        for (const uid of RelationshipStore?.getIgnoredIDs?.() ?? []) knownUserIds.add(uid);
        for (const uid of RelationshipStore?.getMutableRelationships?.()?.keys?.() ?? []) knownUserIds.add(uid);
    } catch {
        // Ignore store access errors
    }

    try {
        for (const aff of UserAffinitiesStore?.getUserAffinities?.() ?? []) {
            if (aff?.otherUserId) knownUserIds.add(aff.otherUserId);
        }
    } catch {
        // Ignore store access errors
    }

    for (const uid of knownUserIds) {
        try {
            const chId = ChannelStore?.getDMFromUserId?.(uid);
            if (chId) {
                addChannel(ChannelStore?.getChannel?.(chId), "store", uid);
            }
        } catch {
            // Ignore per-user lookup errors
        }
    }

    // 4. UserGuildSettingsStore (DM overrides / muted DMs under guildId=null)
    for (const chId of collectGuaranteedDmOverrideIds()) {
        try {
            addChannel(ChannelStore?.getChannel?.(chId), "store");
        } catch {
            // Ignore lookup errors
        }
    }

    // 5. UserSettingsProtoStore frecency channels
    for (const chId of collectFrecencyChannelIds(activeThreadIds)) {
        try {
            addChannel(ChannelStore?.getChannel?.(chId), "store");
        } catch {
            // Ignore lookup errors
        }
    }

    // 6. DraftStore (unsent drafts in closed DMs)
    try {
        const draftState = DraftStore?.getState?.() ?? {};
        for (const userDrafts of Object.values(draftState)) {
            if (!userDrafts || typeof userDrafts !== "object") continue;
            for (const chId of Object.keys(userDrafts)) {
                if (isValidSnowflake(chId)) {
                    addChannel(ChannelStore?.getChannel?.(chId), "store");
                }
            }
        }
    } catch {
        // Ignore draft store errors
    }

    // 7. ReadStateStore local hits (channels already cached in ChannelStore + exact lastMessageId/ts)
    try {
        for (const rs of ReadStateStore?.getAllReadStates?.(true) ?? []) {
            if (!rs?.channelId || rs._guildId) continue;
            if (rs.type !== undefined && rs.type !== 0) continue;
            const ch = ChannelStore?.getChannel?.(rs.channelId);
            if (isPrivateChannelObject(ch)) {
                addChannel(ch, "read_state", undefined, rs._lastMessageId, rs._lastMessageTimestamp);
            }
        }
    } catch {
        // Ignore read state store errors
    }

    // 8. MessageCache._channelMessages (in-memory DM messages & authors)
    try {
        const cacheMap = (MessageCache as any)?._channelMessages;
        const inspectChannelMessages = (chId: string, channelMsgs: any) => {
            if (!isValidSnowflake(chId) || openIds.has(chId) || isKnownGuildOrThreadId(chId, activeThreadIds)) return;
            const ch = ChannelStore?.getChannel?.(chId);
            if (ch?.guild_id) return;
            if (ch && isPrivateChannelObject(ch)) {
                addChannel(ch, "store");
            }
            const arr: any[] = channelMsgs?._array ?? channelMsgs?._messages ?? [];
            if (!Array.isArray(arr) || arr.length === 0) return;
            // Only harvest from cache if ChannelStore knows it's private or it has no guild_id on messages
            const sample = arr[arr.length - 1];
            if (sample?.guild_id) return;
            if (!ch) return;

            for (let i = arr.length - 1; i >= Math.max(0, arr.length - 15); i--) {
                const msg = arr[i];
                if (!msg || msg.guild_id) continue;
                const msgId = typeof msg.id === "string" && isValidSnowflake(msg.id) ? msg.id : undefined;
                const ts = msgId ? snowflakeToTimestamp(msgId) : 0;
                const authorFields = extractUserDisplayFields(msg.author);
                const isPeer = Boolean(authorFields.recipientId && authorFields.recipientId !== currentUserId);
                const snippet = truncateSnippet(msg.content);

                upsertLocal({
                    channelId: chId,
                    isGroupDm: Boolean(ch.isGroupDM?.() || Number(ch.type) === 3),
                    displayName: isPeer && authorFields.displayName ? authorFields.displayName : `DM (${chId})`,
                    username: isPeer ? authorFields.username : undefined,
                    recipientId: isPeer ? authorFields.recipientId : undefined,
                    recipientAvatar: isPeer ? authorFields.recipientAvatar : undefined,
                    isDeletedAccount: isPeer ? authorFields.isDeletedAccount : false,
                    lastMessageId: msgId,
                    lastActivityMs: ts,
                    lastMessageSnippet: snippet,
                    discoverySource: "store",
                    discoveredAtMs: Date.now(),
                });
            }
        };

        if (cacheMap instanceof Map) {
            for (const [chId, val] of cacheMap.entries()) {
                inspectChannelMessages(String(chId), val);
            }
        } else if (cacheMap && typeof cacheMap === "object") {
            for (const [chId, val] of Object.entries(cacheMap)) {
                inspectChannelMessages(chId, val);
            }
        }
    } catch {
        // Ignore MessageCache access errors
    }

    // 9. Optional read-only peek into fastSearch's IndexedDB
    const fastSearchEntries = await readFastSearchDmEntries(currentUserId, openIds, activeThreadIds);
    for (const entry of fastSearchEntries) {
        upsertLocal(entry);
    }

    if (byId.size === 0) return 0;
    return mergeDiscoveredEntries(Array.from(byId.values()), { immediate: true });
}

interface MopUpCandidates {
    priorityChannelIds: string[];
    readStateChannelIds: string[];
    knownUserIds: string[];
    skippedCached: number;
}

function collectFilteredMopUpCandidates(
    currentUserId: string | undefined,
    openIds: ReadonlySet<string>,
    readStateCap: number
): MopUpCandidates {
    const snap = getArchiveSnapshot();
    const scanMeta = getScanMeta();
    const activeThreadIds = buildActiveJoinedThreadIdSet();
    const negChannels = scanMeta.negativeChannelIds ?? {};
    const negUsers = scanMeta.negativeUserIds ?? {};

    const knownChannelIds = new Set<string>(openIds);
    const knownRecipientIds = new Set<string>();
    for (const entry of snap.entries) {
        knownChannelIds.add(entry.channelId);
        if (entry.recipientId) knownRecipientIds.add(entry.recipientId);
    }

    let skippedCached = 0;

    // Priority 0: Guaranteed DM overrides from UserGuildSettingsStore (guildId=null)
    const priorityChannelSet = new Set<string>();
    for (const id of collectGuaranteedDmOverrideIds()) {
        if (knownChannelIds.has(id)) continue;
        if (negChannels[id]) {
            skippedCached++;
            continue;
        }
        priorityChannelSet.add(id);
    }

    // Priority 1: Strictly filtered ReadStateStore entries (type===0, non-guild, non-thread, sorted newest first)
    const readStateCandidates: Array<{ id: string; lastTs: number; }> = [];
    const seenReadState = new Set<string>(priorityChannelSet);

    const considerReadState = (rawId: unknown, guildId: unknown, type: unknown, lastTsRaw: unknown, lastMsgRaw: unknown) => {
        const id = typeof rawId === "string" ? rawId.trim() : rawId != null ? String(rawId) : "";
        if (!isValidSnowflake(id) || guildId || knownChannelIds.has(id) || seenReadState.has(id)) return;
        // Only ReadStateType.CHANNEL (0) represents a real channel read state
        if (type !== undefined && type !== null && Number(type) !== 0) return;
        if (isKnownGuildOrThreadId(id, activeThreadIds)) return;
        if (negChannels[id]) {
            skippedCached++;
            return;
        }
        seenReadState.add(id);
        const msgTs = typeof lastMsgRaw === "string" && isValidSnowflake(lastMsgRaw) ? snowflakeToTimestamp(lastMsgRaw) : 0;
        const rawTs = Number(lastTsRaw);
        const lastTs = Math.max(Number.isFinite(rawTs) ? rawTs : 0, msgTs);
        readStateCandidates.push({ id, lastTs });
    };

    try {
        for (const rs of ReadStateStore?.getAllReadStates?.(true) ?? []) {
            if (rs?.channelId) {
                considerReadState(rs.channelId, rs._guildId, rs.type, rs._lastMessageTimestamp, rs._lastMessageId);
            }
        }
        const byChan = ReadStateStore?.getReadStatesByChannel?.() ?? {};
        for (const [id, st] of Object.entries(byChan)) {
            const state = st as any;
            considerReadState(id, state?._guildId, state?.type, state?._lastMessageTimestamp, state?._lastMessageId);
        }
    } catch {
        // Ignore read state store errors
    }

    // Also include high-signal Frecency non-guild channel IDs at lower timestamp priority
    for (const id of collectFrecencyChannelIds(activeThreadIds)) {
        if (knownChannelIds.has(id) || seenReadState.has(id)) continue;
        if (negChannels[id]) {
            skippedCached++;
            continue;
        }
        seenReadState.add(id);
        readStateCandidates.push({ id, lastTs: 1 });
    }

    readStateCandidates.sort((a, b) => b.lastTs - a.lastTs);
    const readStateChannelIds = readStateCandidates.slice(0, readStateCap).map(c => c.id);

    // Priority 2: Friends & DM-probable affinities
    const userSet = new Set<string>();
    const maybeAddUserId = (rawId: unknown) => {
        const id = typeof rawId === "string" ? rawId.trim() : rawId != null ? String(rawId) : "";
        if (!isValidSnowflake(id) || id === currentUserId || knownRecipientIds.has(id) || userSet.has(id)) return;
        if (negUsers[id]) {
            skippedCached++;
            return;
        }
        try {
            if (ChannelStore?.getDMFromUserId?.(id)) return;
        } catch {
            // Ignore store error
        }
        userSet.add(id);
    };

    try {
        for (const aff of UserAffinitiesStore?.getUserAffinities?.() ?? []) {
            // Filter out server-only affinities with zero DM probability/rank
            if ((aff?.dmProbability ?? 0) > 0 || (aff?.dmRank ?? 0) > 0) {
                maybeAddUserId(aff.otherUserId);
            }
        }
        for (const uid of RelationshipStore?.getFriendIDs?.() ?? []) maybeAddUserId(uid);
        for (const uid of RelationshipStore?.getBlockedIDs?.() ?? []) maybeAddUserId(uid);
        for (const uid of RelationshipStore?.getIgnoredIDs?.() ?? []) maybeAddUserId(uid);
    } catch {
        // Ignore store errors
    }

    return {
        priorityChannelIds: Array.from(priorityChannelSet),
        readStateChannelIds,
        knownUserIds: Array.from(userSet),
        skippedCached,
    };
}

function extractErrorMessage(err: unknown): string {
    if (!err || typeof err !== "object") return "Unknown Discord API error";
    const record = err as Record<string, any>;
    return String(record.body?.message ?? record.message ?? "Unknown Discord API error");
}

function countDeletedAccounts(): number {
    let count = 0;
    for (const entry of getArchiveSnapshot().entries) {
        if (entry.isDeletedAccount) count++;
    }
    return count;
}

export function isDiscoveryScanActive(): boolean {
    return scanRunning;
}

export function pauseDiscoveryScan(): void {
    if (!scanRunning || !activeLimiter) return;
    activeLimiter.pause();
    const prev = getArchiveSnapshot().scan;
    setScanProgress({
        ...prev,
        phase: "paused",
        stageLabel: "Scan paused",
    });
}

export function resumeDiscoveryScan(): void {
    if (!scanRunning || !activeLimiter) return;
    activeLimiter.resume();
    const prev = getArchiveSnapshot().scan;
    setScanProgress({
        ...prev,
        phase: "running",
        stageLabel: "Resuming scan...",
    });
}

export function cancelDiscoveryScan(): void {
    if (!activeController) return;
    activeLimiter?.resume();
    activeController.abort();
}

function resolveScanOptions(options?: DiscoveryDepth | ScanOptions): {
    depth: DiscoveryDepth;
    incremental: boolean;
} {
    if (typeof options === "string") {
        return { depth: options, incremental: true };
    }
    return {
        depth: options?.depth ?? getDefaultScanDepth(),
        incremental: options?.incremental !== false,
    };
}

// Runs the read-only multi-phase closed & deleted-account DM discovery scan:
// Phase 0: 0ms local disk & runtime stores (+ optional fastSearch DB peek)
// Phase 1: Adaptive 5-tab cross-DM timeline search (POST /users/@me/messages/search/tabs) FIRST
// Phase 2: Filtered mop-up (DM overrides, strict ReadStateStore, DM-probable affinities)
export async function startDiscoveryScan(options?: DiscoveryDepth | ScanOptions): Promise<DiscoverySummary> {
    if (scanRunning) {
        const snap = getArchiveSnapshot();
        return {
            discoveredTotal: snap.entries.length,
            newlyAdded: snap.scan.newlyAdded,
            deletedAccountsFound: countDeletedAccounts(),
            requestsSent: snap.scan.requestsSent,
            skippedCached: snap.scan.skippedCached ?? 0,
            durationMs: 0,
        };
    }

    const startedAtMs = Date.now();
    const { depth: chosenDepth, incremental } = resolveScanOptions(options);
    const limits = getDepthLimits(chosenDepth);
    const currentUserId = getCurrentUserId();

    if (!incremental) {
        clearScanMeta();
    }

    const controller = new AbortController();
    const limiter = createReadRateLimiter({
        searchDelayMs: getClampedSearchDelayMs(),
        enableJitter: true,
        jitterMaxMs: 200,
        maxRetries: 5,
    });

    activeController = controller;
    activeLimiter = limiter;
    scanRunning = true;

    let requestsSent = 0;
    let newlyAdded = 0;
    let rateLimitHits = 0;
    let skippedCached = 0;
    let stoppedReason: string | undefined;

    let progressState: ScanProgressState = {
        phase: "running",
        stageLabel: "Loading local Discord caches...",
        requestsSent: 0,
        totalEstimatedRequests: 8,
        discoveredTotal: getArchiveSnapshot().entries.length,
        newlyAdded: 0,
        deletedAccountsFound: countDeletedAccounts(),
        rateLimitHits: 0,
        waitRemainingMs: 0,
        skippedCached: 0,
        incremental,
        stoppedReason: undefined,
        errorMessage: undefined,
    };

    const emit = (patch: Partial<ScanProgressState>) => {
        const snap = getArchiveSnapshot();
        progressState = {
            ...progressState,
            requestsSent,
            discoveredTotal: snap.entries.length,
            newlyAdded,
            deletedAccountsFound: countDeletedAccounts(),
            rateLimitHits,
            skippedCached,
            incremental,
            ...patch,
        };
        setScanProgress(progressState);
    };

    const mergeAndTrack = (
        incoming: Array<Partial<ArchivedDmEntry> & { channelId: string; }>,
        immediate = false
    ): number => {
        if (incoming.length === 0) return 0;
        const added = mergeDiscoveredEntries(incoming, { immediate });
        if (added > 0) {
            newlyAdded += added;
        }
        return added;
    };

    const hooks: ReadRateLimiterHooks = {
        signal: controller.signal,
        onPhaseChange: (phase, detail) => {
            emit({
                phase,
                waitRemainingMs: detail?.waitRemainingMs ?? 0,
            });
        },
        onRateLimitHit: () => {
            rateLimitHits++;
            emit({ rateLimitHits });
        },
        onLog: (level, message) => {
            if (level === "error") logger.error(message);
            else if (level === "warn") logger.warn(message);
            else logger.info(message);
        },
    };

    emit({});

    try {
        // Phase 0: 0ms local cache harvest
        const seededCount = await seedFromLocalCaches();
        if (seededCount > 0) {
            newlyAdded += seededCount;
        }

        const openIds = getRawOpenPrivateChannelIdSet();
        const knownIdsSet = new Set<string>(openIds);
        for (const entry of getArchiveSnapshot().entries) {
            knownIdsSet.add(entry.channelId);
        }

        let authBlocked = false;

        // Phase 1: Adaptive 5-Tab Cross-DM Timeline Search FIRST (streams results in ~1-2s)
        let accountCreatedMs = Date.UTC(2015, 4, 13);
        if (currentUserId && isValidSnowflake(currentUserId)) {
            const ts = snowflakeToTimestamp(currentUserId);
            if (ts > 0) accountCreatedMs = ts;
        }
        const nowMs = Date.now();
        const probeStrategies: SearchTabProbeStrategy[] = ["unfiltered", "self_author", "keyword_fallback"];
        let activeStrategy: SearchTabProbeStrategy | null = null;
        let phase1Requests = 0;

        let probeTotalResults = 0;
        let oldestDmMs = accountCreatedMs;
        let newestProbeOldestMs: number | null = null;
        let oldestProbeNewestMs: number | null = null;

        emit({
            stageLabel: `Phase 1/2 (${limits.label}): Smart 5-tab timeline probe...`,
        });

        for (const strategy of probeStrategies) {
            if (controller.signal.aborted) throw createJobAbortedError();
            if (strategy === "self_author" && !currentUserId) continue;

            const probeBody = buildSmartProbeRequestBody(accountCreatedMs, nowMs, strategy, currentUserId);
            try {
                const res = await limiter.executeWithBackoff(
                    () => RestAPI.post({ url: "/users/@me/messages/search/tabs", body: probeBody }),
                    hooks
                );
                requestsSent++;
                phase1Requests++;

                const tabsObj = res?.body?.tabs ?? {};
                const messagesTab = tabsObj.messages;
                const linksTab = tabsObj.links;

                for (const tabData of Object.values(tabsObj)) {
                    if (!tabData) continue;
                    const inspected = inspectSearchTabResult(tabData, currentUserId, knownIdsSet);
                    const filtered = inspected.entries.filter(e => !openIds.has(e.channelId));
                    mergeAndTrack(filtered, true);
                    for (const e of inspected.entries) knownIdsSet.add(e.channelId);
                }

                if (messagesTab) {
                    const descInfo = inspectSearchTabResult(messagesTab, currentUserId);
                    probeTotalResults = descInfo.totalResults;
                    newestProbeOldestMs = descInfo.oldestMessageMs;
                }
                if (linksTab) {
                    const ascInfo = inspectSearchTabResult(linksTab, currentUserId);
                    if (ascInfo.oldestMessageMs !== null) {
                        oldestDmMs = Math.max(accountCreatedMs, ascInfo.oldestMessageMs);
                    }
                    oldestProbeNewestMs = ascInfo.newestMessageMs;
                }

                activeStrategy = strategy;
                break;
            } catch (err: unknown) {
                if (isJobAbortedError(err) || controller.signal.aborted) {
                    throw createJobAbortedError();
                }
                const authCheck = isCaptchaOrAuthBlock(err);
                if (authCheck.blocked) {
                    authBlocked = true;
                    stoppedReason = "Stopped early: Discord requested CAPTCHA or verification. All discovered DMs were preserved.";
                    break;
                }
                requestsSent++;
                const status = extractHttpStatus(err);
                if (status === 400) {
                    continue;
                }
                const code = extractErrorCode(err);
                stoppedReason = `Timeline search unavailable (${status ?? code ?? "error"}: ${extractErrorMessage(err)}). Preserved all discovered DMs.`;
                break;
            }
        }

        if (activeStrategy && !authBlocked && !stoppedReason) {
            // Short-circuit if the entire DM history fit in the single 5-tab probe
            if (probeTotalResults <= 25) {
                recordCoveredRange({ startMs: accountCreatedMs, endMs: nowMs, depth: chosenDepth });
            } else {
                const interiorStart = oldestProbeNewestMs !== null
                    ? Math.max(oldestDmMs, oldestProbeNewestMs + 1)
                    : oldestDmMs;
                const interiorEnd = newestProbeOldestMs !== null
                    ? Math.min(nowMs, newestProbeOldestMs - 1)
                    : nowMs;

                const scanMeta = getScanMeta();
                const uncoveredRanges = incremental
                    ? subtractCoveredRanges(
                        interiorStart,
                        interiorEnd,
                        scanMeta.coveredRanges,
                        chosenDepth,
                        scanMeta.lastScanAtMs,
                        DAY_MS
                    )
                    : [{ startMs: interiorStart, endMs: interiorEnd }];

                const uncoveredSpanMs = uncoveredRanges.reduce((sum, r) => sum + (r.endMs - r.startMs), 0);
                if (incremental && uncoveredRanges.length === 0) {
                    skippedCached++;
                }

                // Diverse sparse-facet pass (1-2 requests) to leapfrog noisy text chats
                if (
                    probeTotalResults > 500
                    && uncoveredSpanMs >= 7 * DAY_MS
                    && phase1Requests + 2 < limits.maxRequests
                ) {
                    const facetBodies = buildFacetSweepRequests(oldestDmMs, nowMs, activeStrategy, currentUserId);
                    const facetCount = chosenDepth === "fast" ? 1 : facetBodies.length;
                    for (let f = 0; f < facetCount; f++) {
                        if (controller.signal.aborted) throw createJobAbortedError();
                        emit({
                            totalEstimatedRequests: Math.min(limits.maxRequests, requestsSent + 6),
                            stageLabel: `Phase 1/2 (${limits.label}): Scanning media, files & pinned DMs...`,
                        });
                        try {
                            const res = await limiter.executeWithBackoff(
                                () => RestAPI.post({ url: "/users/@me/messages/search/tabs", body: facetBodies[f] }),
                                hooks
                            );
                            requestsSent++;
                            phase1Requests++;
                            const tabsObj = res?.body?.tabs ?? {};
                            for (const tabData of Object.values(tabsObj)) {
                                if (!tabData) continue;
                                const inspected = inspectSearchTabResult(tabData, currentUserId, knownIdsSet);
                                const filtered = inspected.entries.filter(e => !openIds.has(e.channelId));
                                mergeAndTrack(filtered);
                                for (const e of inspected.entries) knownIdsSet.add(e.channelId);
                            }
                        } catch (err: unknown) {
                            if (isJobAbortedError(err) || controller.signal.aborted) {
                                throw createJobAbortedError();
                            }
                            if (isCaptchaOrAuthBlock(err).blocked) {
                                authBlocked = true;
                                stoppedReason = "Stopped early: Discord requested CAPTCHA or verification. All discovered DMs were preserved.";
                                break;
                            }
                            requestsSent++;
                            phase1Requests++;
                            logger.warn(`Facet sweep skipped: ${extractErrorMessage(err)}`);
                        }
                    }
                }

                // Coarse-to-fine quinary sweep with novelty-weighted priority queue
                if (!authBlocked && !stoppedReason && uncoveredRanges.length > 0) {
                    const initialPartitions = chosenDepth === "fast" ? 5 : 10;
                    const topLevelQueue = buildInitialTimelineWindows(uncoveredRanges, initialPartitions);
                    const priorityQueue: TimeWindow[] = [];
                    let zeroNewStreak = 0;

                    while ((topLevelQueue.length > 0 || priorityQueue.length > 0) && phase1Requests < limits.maxRequests) {
                        if (controller.signal.aborted) throw createJobAbortedError();

                        const batch: TimeWindow[] = [];
                        while (batch.length < SEARCH_TAB_NAMES.length && topLevelQueue.length > 0) {
                            const win = topLevelQueue.shift();
                            if (win) batch.push(win);
                        }
                        if (batch.length < SEARCH_TAB_NAMES.length && priorityQueue.length > 0) {
                            priorityQueue.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
                            while (batch.length < SEARCH_TAB_NAMES.length && priorityQueue.length > 0) {
                                const win = priorityQueue.shift();
                                if (win) batch.push(win);
                            }
                        }

                        if (batch.length === 0) break;

                        const remainingWindows = topLevelQueue.length + priorityQueue.length;
                        const estRemainingReqs = Math.min(
                            limits.maxRequests - phase1Requests,
                            Math.ceil(remainingWindows / SEARCH_TAB_NAMES.length) + 1
                        );
                        emit({
                            totalEstimatedRequests: requestsSent + Math.max(1, estRemainingReqs),
                            stageLabel: `Phase 1/2 (${limits.label}): Sweeping timeline (${remainingWindows} windows queued)`,
                        });

                        const reqBody = buildSearchTabsRequestBody(batch, activeStrategy, currentUserId);
                        try {
                            const res = await limiter.executeWithBackoff(
                                () => RestAPI.post({ url: "/users/@me/messages/search/tabs", body: reqBody }),
                                hooks
                            );
                            requestsSent++;
                            phase1Requests++;

                            let batchNewClosed = 0;
                            const tabsObj = res?.body?.tabs ?? {};
                            for (let i = 0; i < batch.length; i++) {
                                const tabName = SEARCH_TAB_NAMES[i];
                                const tabData = tabsObj[tabName];
                                if (!tabData) continue;

                                const inspected = inspectSearchTabResult(tabData, currentUserId, knownIdsSet);
                                const filtered = inspected.entries.filter(e => !openIds.has(e.channelId));
                                batchNewClosed += mergeAndTrack(filtered);
                                for (const e of inspected.entries) knownIdsSet.add(e.channelId);

                                const children = planNextWindows(batch[i], inspected, limits.minWindowMs);
                                if (children.length > 0) {
                                    priorityQueue.push(...children);
                                } else {
                                    // Window completed (pruned or exhausted to minWindowMs) -> record coverage
                                    recordCoveredRange({
                                        startMs: batch[i].startMs,
                                        endMs: batch[i].endMs,
                                        depth: chosenDepth,
                                    });
                                }
                            }

                            // Diminishing-returns early stop in Fast mode once top-level spans finish
                            if (chosenDepth === "fast" && topLevelQueue.length === 0) {
                                if (batchNewClosed === 0) {
                                    zeroNewStreak++;
                                    if (zeroNewStreak >= 4) {
                                        break;
                                    }
                                } else {
                                    zeroNewStreak = 0;
                                }
                            }
                        } catch (err: unknown) {
                            if (isJobAbortedError(err) || controller.signal.aborted) {
                                throw createJobAbortedError();
                            }
                            if (isCaptchaOrAuthBlock(err).blocked) {
                                authBlocked = true;
                                stoppedReason = "Stopped early: Discord requested CAPTCHA or verification. All discovered DMs were preserved.";
                                break;
                            }
                            requestsSent++;
                            phase1Requests++;
                            logger.warn(`Timeline batch skipped: ${extractErrorMessage(err)}`);
                        }
                    }
                }
            }
        }

        // Phase 2: Filtered Mop-Up (runs AFTER Phase 1 so already-discovered DMs are skipped)
        if (!authBlocked) {
            const mopUp = collectFilteredMopUpCandidates(currentUserId, openIds, limits.readStateCap);
            skippedCached += mopUp.skippedCached;

            // Only fetch v2 affinities remotely if UserAffinitiesStore was not already hydrated
            let storeAffinitiesCount = 0;
            try {
                storeAffinitiesCount = (UserAffinitiesStore?.getUserAffinities?.() ?? []).length;
            } catch {
                storeAffinitiesCount = 0;
            }

            if (storeAffinitiesCount === 0) {
                try {
                    const affRes = await limiter.executeWithBackoff(
                        () => RestAPI.get({ url: "/users/@me/affinities/v2/users" }),
                        hooks
                    );
                    requestsSent++;
                    const extraAffs: any[] = Array.isArray(affRes?.body?.user_affinities) ? affRes.body.user_affinities : [];
                    const negUsers = getScanMeta().negativeUserIds ?? {};
                    const seenUsers = new Set(mopUp.knownUserIds);
                    const knownRecipients = new Set(
                        getArchiveSnapshot().entries.map(e => e.recipientId).filter((id): id is string => Boolean(id))
                    );
                    for (const row of extraAffs) {
                        const dmProb = Number(row?.dm_probability ?? row?.dmProbability ?? 0);
                        const dmRank = Number(row?.dm_rank ?? row?.dmRank ?? 0);
                        if (dmProb <= 0 && dmRank <= 0) continue;
                        const uid = String(row?.other_user_id ?? row?.user_id ?? "").trim();
                        if (
                            isValidSnowflake(uid)
                            && uid !== currentUserId
                            && !knownRecipients.has(uid)
                            && !seenUsers.has(uid)
                            && !negUsers[uid]
                            && !ChannelStore?.getDMFromUserId?.(uid)
                        ) {
                            seenUsers.add(uid);
                            mopUp.knownUserIds.push(uid);
                        }
                    }
                } catch (err: unknown) {
                    if (isJobAbortedError(err) || controller.signal.aborted) {
                        throw createJobAbortedError();
                    }
                    if (isCaptchaOrAuthBlock(err).blocked) {
                        authBlocked = true;
                        stoppedReason = "Stopped early: Discord requested verification or authentication.";
                    }
                }
            }

            const readScheduler = createConcurrentReadScheduler(limiter, {
                concurrency: 5,
                globalGapMs: 65,
                bucketGapMs: 30,
            });

            const channelTargets = [...mopUp.priorityChannelIds, ...mopUp.readStateChannelIds];
            if (!authBlocked && channelTargets.length > 0) {
                const negChannelsToRecord: string[] = [];
                emit({
                    totalEstimatedRequests: requestsSent + channelTargets.length + mopUp.knownUserIds.length,
                    stageLabel: `Phase 2/2: Checking ${channelTargets.length} uncached read-state & DM override channels...`,
                });

                await runWithConcurrency(channelTargets, 5, controller.signal, async chId => {
                    if (authBlocked || knownIdsSet.has(chId)) return;
                    try {
                        const res = await readScheduler.execute(
                            `ch_meta:${chId}`,
                            () => RestAPI.get({ url: `/channels/${chId}` }),
                            hooks
                        );
                        requestsSent++;
                        const raw = res?.body;
                        if (raw?.id && !raw.guild_id && (raw.type === 1 || raw.type === 3)) {
                            const entry = buildEntryFromRestChannel(raw, currentUserId, "read_state");
                            if (entry && !openIds.has(entry.channelId)) {
                                mergeAndTrack([entry]);
                                knownIdsSet.add(entry.channelId);
                            }
                        } else {
                            // Guild channel or non-DM -> cache negatively so future scans skip it
                            negChannelsToRecord.push(chId);
                        }
                        emit({
                            stageLabel: `Phase 2/2: Mop-up channels (${getArchiveSnapshot().entries.length} found)`,
                        });
                    } catch (err: unknown) {
                        if (isJobAbortedError(err) || controller.signal.aborted) {
                            throw createJobAbortedError();
                        }
                        if (isCaptchaOrAuthBlock(err).blocked) {
                            authBlocked = true;
                            stoppedReason = "Stopped early: Discord requested verification or authentication.";
                            return;
                        }
                        requestsSent++;
                        const status = extractHttpStatus(err);
                        if (status === 403 || status === 404) {
                            negChannelsToRecord.push(chId);
                        }
                    }
                });

                if (negChannelsToRecord.length > 0) {
                    recordNegativeChannelIds(negChannelsToRecord);
                }
            }

            if (!authBlocked && mopUp.knownUserIds.length > 0) {
                const negUsersToRecord: string[] = [];
                let skipAffinities = false;
                let probesCompleted = 0;
                let notFoundCount = 0;
                const knownRecipients = new Set(
                    getArchiveSnapshot().entries.map(e => e.recipientId).filter((id): id is string => Boolean(id))
                );

                emit({
                    totalEstimatedRequests: requestsSent + mopUp.knownUserIds.length,
                    stageLabel: `Phase 2/2: Checking ${mopUp.knownUserIds.length} friends & DM affinities...`,
                });

                await runWithConcurrency(mopUp.knownUserIds, 5, controller.signal, async uid => {
                    if (authBlocked || skipAffinities || knownRecipients.has(uid)) return;
                    try {
                        const res = await readScheduler.execute(
                            `dm_lookup:${uid}`,
                            () => RestAPI.get({ url: `/users/@me/dms/${uid}` }),
                            hooks
                        );
                        requestsSent++;
                        probesCompleted++;
                        const raw = res?.body;
                        if (raw?.id && (raw.type === 1 || raw.type === 3)) {
                            const entry = buildEntryFromRestChannel(raw, currentUserId, "affinity", uid);
                            if (entry && !openIds.has(entry.channelId)) {
                                mergeAndTrack([entry]);
                                knownIdsSet.add(entry.channelId);
                            }
                            knownRecipients.add(uid);
                        }
                        emit({
                            stageLabel: `Phase 2/2: Friends & affinities (${getArchiveSnapshot().entries.length} found)`,
                        });
                    } catch (err: unknown) {
                        if (isJobAbortedError(err) || controller.signal.aborted) {
                            throw createJobAbortedError();
                        }
                        if (isCaptchaOrAuthBlock(err).blocked) {
                            authBlocked = true;
                            stoppedReason = "Stopped early: Discord requested verification or authentication.";
                            return;
                        }
                        requestsSent++;
                        probesCompleted++;
                        const status = extractHttpStatus(err);
                        if (status === 405) {
                            skipAffinities = true;
                            return;
                        }
                        if (status === 404) {
                            notFoundCount++;
                            negUsersToRecord.push(uid);
                            // Abort early if endpoint is returning >80% 404s after 10 probes
                            if (probesCompleted >= 10 && notFoundCount / probesCompleted > 0.8) {
                                skipAffinities = true;
                            }
                        }
                    }
                });

                if (negUsersToRecord.length > 0) {
                    recordNegativeUserIds(negUsersToRecord);
                }
            }
        }

        if (!authBlocked && !stoppedReason) {
            setLastScanAtMs(Date.now());
        }

        const totalNow = getArchiveSnapshot().entries.length;
        const deletedNow = countDeletedAccounts();
        const durationMs = Date.now() - startedAtMs;
        const summaryLabel = stoppedReason
            || `Scan complete in ${(durationMs / 1000).toFixed(1)}s: ${totalNow} archived DMs (+${newlyAdded} new, ${deletedNow} deleted).`;

        emit({
            phase: "completed",
            stageLabel: summaryLabel,
            totalEstimatedRequests: requestsSent,
            waitRemainingMs: 0,
            stoppedReason,
        });

        return {
            discoveredTotal: totalNow,
            newlyAdded,
            deletedAccountsFound: deletedNow,
            requestsSent,
            skippedCached,
            durationMs,
            stoppedReason,
        };
    } catch (err: unknown) {
        const totalNow = getArchiveSnapshot().entries.length;
        const deletedNow = countDeletedAccounts();
        const durationMs = Date.now() - startedAtMs;

        if (isJobAbortedError(err) || controller.signal.aborted) {
            emit({
                phase: "cancelled",
                stageLabel: `Scan cancelled. Kept ${totalNow} archived DMs (+${newlyAdded} new).`,
                waitRemainingMs: 0,
            });
            return {
                discoveredTotal: totalNow,
                newlyAdded,
                deletedAccountsFound: deletedNow,
                requestsSent,
                skippedCached,
                durationMs,
                stoppedReason: "Cancelled by user.",
            };
        }

        const status = extractHttpStatus(err);
        const code = extractErrorCode(err);
        const msg = extractErrorMessage(err);
        const failLabel = `Scan failed (${status ?? code ?? "error"}): ${msg}`;
        logger.error(failLabel, err);
        emit({
            phase: "error",
            stageLabel: failLabel,
            errorMessage: msg,
            waitRemainingMs: 0,
        });
        return {
            discoveredTotal: totalNow,
            newlyAdded,
            deletedAccountsFound: deletedNow,
            requestsSent,
            skippedCached,
            durationMs,
            stoppedReason: failLabel,
        };
    } finally {
        scanRunning = false;
        activeController = null;
        activeLimiter = null;
        await flushArchivePersistence();
    }
}

// Resolves user-pasted channel IDs, user IDs, or Discord mentions using local caches
// and strictly read-only GET requests (never calls POST /users/@me/channels)
export async function resolveManualIds(rawInput: string): Promise<{
    added: number;
    resolved: number;
    failed: number;
    errors: string[];
}> {
    const ids = parseBulkDiscordIds(rawInput);
    const errors: string[] = [];
    if (ids.length === 0) {
        return { added: 0, resolved: 0, failed: 0, errors: ["No valid Discord IDs or mentions found."] };
    }

    const currentUserId = getCurrentUserId();
    const limiter = createReadRateLimiter({ searchDelayMs: getClampedSearchDelayMs(), maxRetries: 3 });
    const scheduler = createConcurrentReadScheduler(limiter, { concurrency: 3, globalGapMs: 80, bucketGapMs: 40 });

    let added = 0;
    let resolved = 0;
    let failed = 0;
    let authBlocked = false;

    const recordEntry = (entry: Partial<ArchivedDmEntry> & { channelId: string; }) => {
        const existed = getArchiveSnapshot().byId.has(entry.channelId);
        const addedDelta = mergeDiscoveredEntries([entry], { immediate: true });
        if (!existed && addedDelta > 0) {
            added++;
        }
        resolved++;
    };

    for (const id of ids) {
        if (authBlocked) {
            failed++;
            errors.push(`${id}: skipped after verification/auth block.`);
            continue;
        }

        // 1. Try local stores first (channel ID or user ID)
        try {
            const localCh = ChannelStore?.getChannel?.(id);
            if (isPrivateChannelObject(localCh)) {
                const entry = buildEntryFromStoreChannel(localCh, currentUserId, "manual");
                if (entry) {
                    recordEntry(entry);
                    continue;
                }
            }

            const dmIdForUser = ChannelStore?.getDMFromUserId?.(id);
            if (dmIdForUser) {
                const dmCh = ChannelStore?.getChannel?.(dmIdForUser);
                const entry = buildEntryFromStoreChannel(dmCh, currentUserId, "manual", id);
                if (entry) {
                    recordEntry(entry);
                    continue;
                }
            }
        } catch {
            // Fall through to read-only REST lookups
        }

        // 2. Try read-only GET /channels/{id}
        let found = false;
        try {
            const res = await scheduler.execute(
                `manual_ch:${id}`,
                () => RestAPI.get({ url: `/channels/${id}` })
            );
            const raw = res?.body;
            if (raw?.id && !raw.guild_id && (raw.type === 1 || raw.type === 3)) {
                const entry = buildEntryFromRestChannel(raw, currentUserId, "manual");
                if (entry) {
                    recordEntry(entry);
                    found = true;
                }
            }
        } catch (err: unknown) {
            if (isCaptchaOrAuthBlock(err).blocked) {
                authBlocked = true;
                failed++;
                errors.push(`${id}: stopped — Discord requested verification or authentication.`);
                continue;
            }
        }

        if (found) continue;

        // 3. Fallback: read-only GET /users/@me/dms/{id} in case it is a user ID
        try {
            const res = await scheduler.execute(
                `manual_dm:${id}`,
                () => RestAPI.get({ url: `/users/@me/dms/${id}` })
            );
            const raw = res?.body;
            if (raw?.id && (raw.type === 1 || raw.type === 3)) {
                const entry = buildEntryFromRestChannel(raw, currentUserId, "manual", id);
                if (entry) {
                    recordEntry(entry);
                    continue;
                }
            }
            failed++;
            errors.push(`${id}: no accessible DM found.`);
        } catch (err: unknown) {
            if (isCaptchaOrAuthBlock(err).blocked) {
                authBlocked = true;
                failed++;
                errors.push(`${id}: stopped — Discord requested verification or authentication.`);
                continue;
            }
            const status = extractHttpStatus(err);
            const code = extractErrorCode(err);
            failed++;
            errors.push(`${id}: ${status ?? code ?? "error"} (${extractErrorMessage(err)})`);
        }
    }

    await flushArchivePersistence();
    return { added, resolved, failed, errors };
}
