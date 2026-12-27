/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";
import { findByCodeLazy, findByPropsLazy } from "@webpack";
import {
    ChannelActionCreators,
    ChannelStore,
    FluxDispatcher,
    MessageActions,
    MessageStore,
    NavigationRouter,
    PrivateChannelSortStore,
    RestAPI,
    showToast,
    UserStore,
} from "@webpack/common";

import {
    getArchiveSnapshot,
    markEntryInaccessible,
    markSessionOpened,
    mergeDiscoveredEntries,
    setOpeningChannelId,
    unmarkSessionOpened,
} from "../store/archiveStore";
import type { ArchivedDmEntry } from "../types";
import { extractRawChannelMetadata } from "../utils/deletedUser";
import { extractHttpStatus } from "../utils/httpErrors";

const logger = new Logger("DMArchive:ChannelOpener");

const SelectedChannelActionCreators = findByPropsLazy("selectPrivateChannel");
const createChannelRecordFromServer = findByCodeLazy(".GUILD_TEXT]", "fromServer)");

const openingChannels = new Set<string>();

function getErrorMessage(err: unknown, fallback: string): string {
    if (!err || typeof err !== "object") {
        return typeof err === "string" && err.trim() ? err.trim() : fallback;
    }
    const record = err as Record<string, any>;
    const bodyMessage = typeof record.body?.message === "string" ? record.body.message.trim() : "";
    if (bodyMessage) return bodyMessage;
    const msg = typeof record.message === "string" ? record.message.trim() : "";
    return msg || fallback;
}

function isInOpenPrivateChannelList(channelId: string): boolean {
    try {
        const ids = PrivateChannelSortStore?.getPrivateChannelIds?.();
        return Array.isArray(ids) && ids.includes(channelId);
    } catch {
        return false;
    }
}

function selectOrNavigateToDm(channelId: string): void {
    try {
        if (typeof NavigationRouter?.transitionTo === "function") {
            NavigationRouter.transitionTo(`/channels/@me/${channelId}`);
            return;
        }
    } catch (err) {
        logger.warn(`NavigationRouter.transitionTo failed for ${channelId}, falling back`, err);
    }

    SelectedChannelActionCreators?.selectPrivateChannel?.(channelId);
}

function ensureMessagesFetched(channelId: string): void {
    try {
        const messages = MessageStore?.getMessages?.(channelId);
        const hasMessages = Array.isArray(messages?._array) && messages._array.length > 0;
        if (hasMessages) return;
        if (MessageStore?.isLoadingMessages?.(channelId)) return;

        const maybePromise = MessageActions?.fetchMessages?.({ channelId, limit: 50 });
        if (maybePromise && typeof maybePromise.catch === "function") {
            maybePromise.catch((err: unknown) => {
                logger.warn(`Failed to fetch messages for ${channelId}`, err);
            });
        }
    } catch (err) {
        logger.warn(`Error triggering message fetch for ${channelId}`, err);
    }
}

function hydrateRecipients(recipients: unknown, channelId: string): void {
    if (!Array.isArray(recipients)) return;
    for (const recipient of recipients) {
        if (!recipient || typeof recipient !== "object" || !(recipient as Record<string, unknown>).id) continue;
        try {
            FluxDispatcher.dispatch({ type: "USER_UPDATE", user: recipient });
        } catch (err) {
            logger.warn(`Failed to hydrate recipient for channel ${channelId}`, err);
        }
    }
}

function hydrateChannelRecord(rawChannel: Record<string, any>, channelId: string): boolean {
    try {
        FluxDispatcher.dispatch({ type: "CHANNEL_CREATE", channel: rawChannel });
    } catch (err) {
        logger.warn(`CHANNEL_CREATE dispatch failed for ${channelId}`, err);
    }

    if (ChannelStore.getChannel(channelId)) return true;

    try {
        const record = createChannelRecordFromServer(rawChannel);
        if (record) {
            FluxDispatcher.dispatch({ type: "CHANNEL_CREATE", channel: record });
        }
    } catch (err) {
        logger.warn(`createChannelRecordFromServer fallback failed for ${channelId}`, err);
    }

    return Boolean(ChannelStore.getChannel(channelId));
}

// Opens an archived or deleted-account DM using read-only GET /channels/{id}
// without calling POST /users/@me/channels or evicting server-side open DMs
export async function openArchivedDm(entry: ArchivedDmEntry): Promise<boolean> {
    const rawId = typeof entry === "string" ? entry : entry?.channelId;
    const trimmedId = typeof rawId === "string" ? rawId.trim() : "";
    if (!trimmedId) return false;
    if (openingChannels.has(trimmedId)) return false;

    openingChannels.add(trimmedId);
    setOpeningChannelId(trimmedId);

    let markedBeforeHydrate = false;

    try {
        if (ChannelStore.getChannel(trimmedId)) {
            if (!isInOpenPrivateChannelList(trimmedId)) {
                markSessionOpened(trimmedId);
            }
            selectOrNavigateToDm(trimmedId);
            ensureMessagesFetched(trimmedId);
            return true;
        }

        const res = await RestAPI.get({ url: `/channels/${trimmedId}` });
        const rawChannel = res?.body ?? res;
        if (!rawChannel || typeof rawChannel !== "object" || !rawChannel.id) {
            showToast({ text: "Discord returned an invalid channel payload.", variant: "critical" });
            return false;
        }

        const currentUserId = UserStore.getCurrentUser()?.id;
        const metadata = extractRawChannelMetadata(rawChannel, currentUserId);
        if (metadata) {
            mergeDiscoveredEntries([{
                ...metadata,
                metadataEnriched: true,
                inaccessible: false,
            }], { immediate: true });
        }

        hydrateRecipients(rawChannel.recipients, trimmedId);

        // Mark session-opened BEFORE dispatching CHANNEL_CREATE to prevent sidebar flicker
        markSessionOpened(trimmedId);
        markedBeforeHydrate = true;

        const hydrated = hydrateChannelRecord(rawChannel, trimmedId);
        if (!hydrated) {
            unmarkSessionOpened(trimmedId);
            markedBeforeHydrate = false;
            showToast({ text: "Could not load this channel into Discord.", variant: "critical" });
            return false;
        }

        selectOrNavigateToDm(trimmedId);
        ensureMessagesFetched(trimmedId);
        return true;
    } catch (err) {
        if (markedBeforeHydrate) {
            unmarkSessionOpened(trimmedId);
        }

        const status = extractHttpStatus(err);
        if (status === 403 || status === 404) {
            markEntryInaccessible(trimmedId, true);
            showToast({ text: "This chat is no longer accessible on Discord.", variant: "critical" });
            return false;
        }

        const error = getErrorMessage(err, "Failed to open archived DM.");
        logger.error(`Failed to open archived DM ${trimmedId}`, err);
        showToast({ text: error, variant: "critical" });
        return false;
    } finally {
        openingChannels.delete(trimmedId);
        if (getArchiveSnapshot().ui.openingChannelId === trimmedId) {
            setOpeningChannelId(null);
        }
    }
}

// Explicitly re-opens a non-deleted 1-on-1 DM on Discord's server open-DM list
// Single owner of success/error toasts for re-open actions
export async function reopenDmOnDiscordServer(entry: ArchivedDmEntry): Promise<boolean> {
    if (!entry) return false;
    const { channelId, isGroupDm, isDeletedAccount, recipientId } = entry;

    if (isGroupDm || isDeletedAccount || !recipientId) {
        showToast({ text: "Only non-deleted 1-on-1 DMs can be re-opened in Discord.", variant: "critical" });
        return false;
    }

    try {
        const opened = await ChannelActionCreators.openPrivateChannel(recipientId);
        const targetChannelId = typeof opened === "string" && opened ? opened : channelId;

        unmarkSessionOpened(channelId);
        if (targetChannelId !== channelId) {
            unmarkSessionOpened(targetChannelId);
        }

        selectOrNavigateToDm(targetChannelId);
        ensureMessagesFetched(targetChannelId);
        showToast({ text: "Re-opened DM in Discord Open DMs.", variant: "success" });
        return true;
    } catch (err) {
        const message = getErrorMessage(err, "Failed to re-open DM on Discord.");
        logger.error(`Failed to re-open DM ${channelId} (recipient ${recipientId})`, err);
        showToast({ text: message, variant: "critical" });
        return false;
    }
}
