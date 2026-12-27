/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isValidSnowflake, snowflakeToTimestamp } from "./snowflake";

const POMELO_DELETED_RE = /^deleted_user_[a-f0-9]+$/i;
const LEGACY_DELETED_RE = /^Deleted User(?:\s+#?[a-f0-9]+)?$/i;
const LEGACY_DELETED_DISCRIM_RE = /^Deleted User#\d{4}$/i;

const DM_PREFIX_RE = /^(?:Direct Message with|DM:|Group DM:|Group:)\s+/i;
const DELETED_DISCRIM_SUFFIX_RE = /^(Deleted User)#0000$/i;

export interface ExtractedUserDisplayFields {
    recipientId?: string;
    displayName: string;
    username?: string;
    recipientAvatar?: string | null;
    isDeletedAccount: boolean;
}

export interface ExtractedChannelMetadata {
    channelId: string;
    isGroupDm: boolean;
    displayName: string;
    username?: string;
    recipientId?: string;
    recipientAvatar?: string | null;
    groupIcon?: string | null;
    groupMemberCount?: number;
    isDeletedAccount: boolean;
    lastMessageId?: string;
    lastActivityMs: number;
}

// Matches Pomelo (deleted_user_<hex>) and legacy (Deleted User#0000) usernames
export function isDeletedAccountUsername(username?: string | null, discriminator?: string | null): boolean {
    const trimmedUser = typeof username === "string" ? username.trim() : "";
    const trimmedDiscrim = typeof discriminator === "string" ? discriminator.trim() : "";

    if (trimmedUser) {
        if (POMELO_DELETED_RE.test(trimmedUser)) return true;
        if (LEGACY_DELETED_RE.test(trimmedUser)) return true;
        if (LEGACY_DELETED_DISCRIM_RE.test(trimmedUser)) return true;
    }

    if (trimmedDiscrim === "0000") {
        if (!trimmedUser || trimmedUser.toLowerCase() === "deleted user") {
            return true;
        }
    }

    return false;
}

// Checks a Discord user object (REST snake_case or store camelCase) for deleted-account heuristics
export function isDeletedUserObject(user: any): boolean {
    if (!user || typeof user !== "object") return false;

    const username = typeof user.username === "string" ? user.username : undefined;
    const globalName = typeof user.global_name === "string"
        ? user.global_name
        : typeof user.globalName === "string"
            ? user.globalName
            : undefined;
    const discriminator = typeof user.discriminator === "string" ? user.discriminator : undefined;

    if (isDeletedAccountUsername(username, discriminator)) {
        return true;
    }

    const trimmedGlobal = globalName?.trim() ?? "";
    if (trimmedGlobal.toLowerCase() === "deleted user" && user.avatar == null) {
        return true;
    }

    return false;
}

export function isDeletedUser(user: any): boolean {
    return isDeletedUserObject(user);
}

// True when rawDisplayName is empty or a generic fallback placeholder
export function isPlaceholderDisplayName(rawDisplayName: string, channelId: string): boolean {
    const trimmed = typeof rawDisplayName === "string" ? rawDisplayName.trim() : "";
    if (!trimmed) return true;
    if (trimmed === channelId) return true;

    const lower = trimmed.toLowerCase();
    if (lower === "unknown channel" || lower === "unknown dm" || lower === "direct message") {
        return true;
    }
    if (lower === `dm (${channelId.toLowerCase()})`) return true;
    if (lower === `group dm (${channelId.toLowerCase()})`) return true;
    if (lower === `channel ${channelId.toLowerCase()}`) return true;
    if (lower === `group ${channelId.toLowerCase()}`) return true;

    return false;
}

// Strips leading DM/Group prefixes and legacy #0000 suffix from Deleted User labels
export function stripDmPrefix(rawLabel: string): string {
    if (typeof rawLabel !== "string") return "";
    let cleaned = rawLabel.trim();
    cleaned = cleaned.replace(DM_PREFIX_RE, "").trim();
    cleaned = cleaned.replace(DELETED_DISCRIM_SUFFIX_RE, "$1").trim();
    return cleaned;
}

// Extracts normalized display fields from either REST snake_case or store camelCase user objects
export function extractUserDisplayFields(user: any): ExtractedUserDisplayFields {
    if (!user || typeof user !== "object") {
        return {
            displayName: "",
            isDeletedAccount: false,
        };
    }

    const recipientId = typeof user.id === "string" && user.id.trim()
        ? user.id.trim()
        : undefined;
    const username = typeof user.username === "string" && user.username.trim()
        ? user.username.trim()
        : undefined;
    const globalName = typeof user.global_name === "string"
        ? user.global_name.trim()
        : typeof user.globalName === "string"
            ? user.globalName.trim()
            : "";
    const recipientAvatar = typeof user.avatar === "string"
        ? user.avatar
        : user.avatar === null
            ? null
            : undefined;
    const isDeletedAccount = isDeletedUserObject(user);

    let displayName = globalName ? stripDmPrefix(globalName) : "";
    if (!displayName && username) {
        displayName = stripDmPrefix(username);
    }
    if (!displayName && isDeletedAccount) {
        displayName = "Deleted User";
    }

    return {
        recipientId,
        displayName,
        username,
        recipientAvatar,
        isDeletedAccount,
    };
}

// Collapses whitespace and truncates message content for row preview snippets
export function truncateSnippet(content: unknown, maxLen = 96): string | undefined {
    if (typeof content !== "string") return undefined;
    const cleaned = content.replace(/\s+/g, " ").trim();
    if (!cleaned) return undefined;

    const limit = Math.max(4, Math.floor(Number.isFinite(maxLen) ? maxLen : 96));
    if (cleaned.length <= limit) return cleaned;
    return `${cleaned.slice(0, limit - 1).trimEnd()}…`;
}

// Normalizes a raw Discord private channel object into clean archive metadata.
// Uses 0 for lastActivityMs when no valid message snowflake is present.
export function extractRawChannelMetadata(
    rawChannel: any,
    currentUserId?: string
): ExtractedChannelMetadata | null {
    if (!rawChannel || typeof rawChannel !== "object") return null;

    const channelId = typeof rawChannel.id === "string" ? rawChannel.id.trim() : "";
    if (!channelId) return null;

    const channelType = Number(rawChannel.type);
    const isGroupDm = channelType === 3;

    const recipients: any[] = Array.isArray(rawChannel.recipients) ? rawChannel.recipients : [];
    const recipientIds: string[] = Array.isArray(rawChannel.recipient_ids)
        ? rawChannel.recipient_ids
        : Array.isArray(rawChannel.recipientIds)
            ? rawChannel.recipientIds
            : [];

    const rawLastMsgId = typeof rawChannel.last_message_id === "string"
        ? rawChannel.last_message_id.trim()
        : typeof rawChannel.lastMessageId === "string"
            ? rawChannel.lastMessageId.trim()
            : "";
    const lastMessageId = isValidSnowflake(rawLastMsgId) ? rawLastMsgId : undefined;
    const lastActivityMs = lastMessageId ? snowflakeToTimestamp(lastMessageId) : 0;

    const rawChannelName = typeof rawChannel.name === "string" ? stripDmPrefix(rawChannel.name) : "";

    if (isGroupDm) {
        const icon = typeof rawChannel.icon === "string" ? rawChannel.icon : null;
        const memberCount = recipients.length > 0
            ? recipients.length + (currentUserId && !recipients.some(r => r?.id === currentUserId) ? 1 : 0)
            : recipientIds.length > 0
                ? recipientIds.length + (currentUserId && !recipientIds.includes(currentUserId) ? 1 : 0)
                : undefined;

        let displayName = rawChannelName;
        if (!displayName && recipients.length > 0) {
            const labels = recipients
                .filter(r => r && r.id !== currentUserId)
                .map(r => extractUserDisplayFields(r).displayName)
                .filter(Boolean);
            if (labels.length > 0) {
                displayName = labels.slice(0, 3).join(", ");
            }
        }
        if (!displayName) {
            displayName = `Group DM (${channelId})`;
        }

        return {
            channelId,
            isGroupDm: true,
            displayName,
            groupIcon: icon,
            groupMemberCount: memberCount,
            isDeletedAccount: false,
            lastMessageId,
            lastActivityMs,
        };
    }

    const peer = recipients.find(r => r && r.id !== currentUserId) ?? recipients[0];
    const peerFields = extractUserDisplayFields(peer);
    const peerIdFromList = recipientIds.find(id => typeof id === "string" && id !== currentUserId) ?? recipientIds[0];
    const recipientId = peerFields.recipientId
        ?? (typeof peerIdFromList === "string" && peerIdFromList.trim() ? peerIdFromList.trim() : undefined);

    const { username, recipientAvatar } = peerFields;
    const isDeletedAccount = peer
        ? peerFields.isDeletedAccount
        : isDeletedAccountUsername(username) || isDeletedAccountUsername(rawChannelName);

    let { displayName } = peerFields;
    if (!displayName && rawChannelName) {
        displayName = rawChannelName;
    }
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
        username,
        recipientId,
        recipientAvatar,
        isDeletedAccount,
        lastMessageId,
        lastActivityMs,
    };
}
