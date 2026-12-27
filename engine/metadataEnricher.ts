/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";
import { ChannelStore, RestAPI, UserStore } from "@webpack/common";

import { getClampedSearchDelayMs } from "../settings";
import {
    entryNeedsEnrichment,
    flushArchivePersistence,
    getArchiveSnapshot,
    markEntryInaccessible,
    mergeDiscoveredEntries,
    setEnrichState,
} from "../store/archiveStore";
import type { ArchivedDmEntry } from "../types";
import {
    extractRawChannelMetadata,
    extractUserDisplayFields,
    isPlaceholderDisplayName,
} from "../utils/deletedUser";
import { extractHttpStatus, isCaptchaOrAuthBlock } from "../utils/httpErrors";
import {
    type ConcurrentReadScheduler,
    createConcurrentReadScheduler,
    createJobAbortedError,
    createReadRateLimiter,
    isJobAbortedError,
    runWithConcurrency,
} from "../utils/rateLimiter";

const logger = new Logger("DMArchive:Enricher");
const ENRICH_CONCURRENCY = 4;

let enrichController: AbortController | null = null;
let enrichRunning = false;

function getCurrentUserId(): string | undefined {
    try {
        return UserStore?.getCurrentUser?.()?.id;
    } catch {
        return undefined;
    }
}

// 0ms local enrichment pass from ChannelStore + UserStore before firing any network calls
export function enrichLocalEntries(): number {
    const currentUserId = getCurrentUserId();
    const { entries } = getArchiveSnapshot();
    const updates: Array<Partial<ArchivedDmEntry> & { channelId: string; }> = [];

    for (const entry of entries) {
        if (entry.inaccessible) continue;
        if (!entryNeedsEnrichment(entry)) continue;

        let patch: (Partial<ArchivedDmEntry> & { channelId: string; }) | null = null;

        try {
            const localCh = ChannelStore?.getChannel?.(entry.channelId);
            if (localCh && !localCh.guild_id && (localCh.type === 1 || localCh.type === 3 || localCh.isDM?.() || localCh.isGroupDM?.())) {
                const meta = extractRawChannelMetadata(localCh, currentUserId);
                if (meta) {
                    patch = {
                        ...meta,
                        metadataEnriched: !isPlaceholderDisplayName(meta.displayName, entry.channelId) && Boolean(meta.lastMessageId),
                    };
                }
            }
        } catch {
            // Ignore store access errors
        }

        const recipientId = patch?.recipientId ?? entry.recipientId;
        if (recipientId && !entry.isGroupDm) {
            try {
                const liveUser = UserStore?.getUser?.(recipientId);
                if (liveUser) {
                    const fields = extractUserDisplayFields(liveUser);
                    const nextDisplay = fields.displayName || patch?.displayName || entry.displayName;
                    const resolvedName = !isPlaceholderDisplayName(nextDisplay, entry.channelId);
                    const hasLastMsg = Boolean(patch?.lastMessageId || entry.lastMessageId);

                    patch = {
                        ...(patch ?? { channelId: entry.channelId }),
                        channelId: entry.channelId,
                        displayName: nextDisplay,
                        username: fields.username ?? patch?.username ?? entry.username,
                        recipientId,
                        recipientAvatar: fields.recipientAvatar !== undefined
                            ? fields.recipientAvatar
                            : (patch?.recipientAvatar ?? entry.recipientAvatar),
                        isDeletedAccount: fields.isDeletedAccount || Boolean(patch?.isDeletedAccount || entry.isDeletedAccount),
                        metadataEnriched: resolvedName && hasLastMsg,
                    };
                }
            } catch {
                // Ignore user store errors
            }
        }

        if (patch) {
            updates.push(patch);
        }
    }

    if (updates.length === 0) return 0;
    mergeDiscoveredEntries(updates, { immediate: true });
    return updates.length;
}

async function fetchAndMergeChannel(
    channelId: string,
    scheduler: ConcurrentReadScheduler,
    signal?: AbortSignal
): Promise<boolean> {
    const currentUserId = getCurrentUserId();

    try {
        const res = await scheduler.execute(
            `enrich:${channelId}`,
            () => RestAPI.get({ url: `/channels/${channelId}` }),
            { signal }
        );
        const raw = res?.body;
        if (!raw || typeof raw !== "object" || raw.guild_id) {
            return false;
        }
        const meta = extractRawChannelMetadata(raw, currentUserId);
        if (!meta) return false;

        mergeDiscoveredEntries([{
            ...meta,
            metadataEnriched: true,
            inaccessible: false,
        }]);
        return true;
    } catch (err: unknown) {
        if (isJobAbortedError(err) || signal?.aborted) {
            throw createJobAbortedError();
        }
        if (isCaptchaOrAuthBlock(err).blocked) {
            throw err;
        }

        const status = extractHttpStatus(err);
        if (status === 403 || status === 404) {
            markEntryInaccessible(channelId, true);
            return false;
        }

        logger.warn(`Failed enriching channel ${channelId} (${status ?? "error"})`, err);
        return false;
    }
}

export function isMetadataEnrichmentActive(): boolean {
    return enrichRunning;
}

export function cancelMetadataEnrichment(): void {
    enrichController?.abort();
}

// Fetches full read-only metadata (GET /channels/{id}) for a single archived DM
export async function refreshSingleEntryMetadata(channelId: string): Promise<boolean> {
    if (!channelId) return false;

    const limiter = createReadRateLimiter({
        searchDelayMs: getClampedSearchDelayMs(),
        maxRetries: 3,
    });
    const scheduler = createConcurrentReadScheduler(limiter, {
        concurrency: 1,
        globalGapMs: 80,
        bucketGapMs: 60,
    });

    try {
        return await fetchAndMergeChannel(channelId, scheduler);
    } catch (err) {
        if (!isCaptchaOrAuthBlock(err).blocked) {
            logger.warn(`Failed refreshing metadata for ${channelId}`, err);
        }
        return false;
    } finally {
        await flushArchivePersistence();
    }
}

// Batch-enriches archived DMs missing real names, recipient IDs, or lastMessageId
// starting with a 0ms local pass before making read-only GET /channels/{id} calls
export async function startMetadataEnrichment(
    channelIds?: string[]
): Promise<{ enriched: number; failed: number; skipped: number; }> {
    if (enrichRunning) {
        return { enriched: 0, failed: 0, skipped: 0 };
    }

    const locallyEnriched = enrichLocalEntries();
    const snap = getArchiveSnapshot();

    let targets: string[];
    let skipped = locallyEnriched;

    if (channelIds && channelIds.length > 0) {
        const unique = Array.from(new Set(channelIds.filter(Boolean)));
        targets = unique.filter(id => {
            const entry = snap.byId.get(id);
            if (!entry) return true;
            if (entry.inaccessible) {
                skipped++;
                return false;
            }
            return true;
        });
    } else {
        targets = snap.entries
            .filter(entryNeedsEnrichment)
            .map(entry => entry.channelId);
    }

    if (targets.length === 0) {
        await flushArchivePersistence();
        return { enriched: locallyEnriched, failed: 0, skipped };
    }

    const controller = new AbortController();
    const limiter = createReadRateLimiter({
        searchDelayMs: getClampedSearchDelayMs(),
        enableJitter: true,
        jitterMaxMs: 150,
        maxRetries: 4,
    });
    const scheduler = createConcurrentReadScheduler(limiter, {
        concurrency: ENRICH_CONCURRENCY,
        globalGapMs: 80,
        bucketGapMs: 60,
    });

    enrichController = controller;
    enrichRunning = true;

    let done = 0;
    let enriched = locallyEnriched;
    let failed = 0;
    let authBlocked = false;

    setEnrichState({ running: true, done: 0, total: targets.length });

    try {
        await runWithConcurrency(targets, ENRICH_CONCURRENCY, controller.signal, async channelId => {
            if (authBlocked) {
                skipped++;
                return;
            }
            try {
                const ok = await fetchAndMergeChannel(channelId, scheduler, controller.signal);
                if (ok) enriched++;
                else failed++;
            } catch (err: unknown) {
                if (isJobAbortedError(err) || controller.signal.aborted) {
                    throw createJobAbortedError();
                }
                if (isCaptchaOrAuthBlock(err).blocked) {
                    authBlocked = true;
                    skipped++;
                    return;
                }
                failed++;
            } finally {
                done++;
                setEnrichState({ running: true, done, total: targets.length });
            }
        });
    } catch (err) {
        if (!isJobAbortedError(err) && !controller.signal.aborted) {
            logger.error("Metadata enrichment error", err);
        }
    } finally {
        enrichRunning = false;
        enrichController = null;
        setEnrichState({ running: false, done: 0, total: 0 });
        await flushArchivePersistence();
    }

    return { enriched, failed, skipped };
}
