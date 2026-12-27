/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { strFromU8, unzipSync } from "fflate";

import { flushArchivePersistence, mergeDiscoveredEntries } from "../store/archiveStore";
import type { ArchivedDmEntry, DataPackageImportResult } from "../types";
import { isDeletedAccountUsername, stripDmPrefix } from "../utils/deletedUser";
import { isValidSnowflake } from "../utils/snowflake";

const INDEX_DM_PREFIX_RE = /^Direct Message with\s+(.+)$/i;
const DISCRIM_SUFFIX_RE = /^(.+?)#(\d{1,4})$/;
const PACKAGE_ENTRY_FILTER_RE = /(?:^|\/)(?:account\/user\.json|messages\/(?:index\.json|c?\d{15,21}\/channel\.json))$/i;
const CHANNEL_JSON_PATH_RE = /(?:^|\/)messages\/c?(\d{15,21})\/channel\.json$/i;

function normalizeZipEntries(rawEntries: Record<string, Uint8Array>): Map<string, Uint8Array> {
    const map = new Map<string, Uint8Array>();
    for (const [key, val] of Object.entries(rawEntries)) {
        const normalized = key.replace(/\\/g, "/").replace(/^\.\//, "");
        map.set(normalized, val);
    }
    return map;
}

function findEntryIgnoreCase(map: Map<string, Uint8Array>, suffix: string): Uint8Array | undefined {
    const lowerTarget = suffix.toLowerCase();
    for (const [key, val] of map.entries()) {
        const lowerKey = key.toLowerCase();
        if (lowerKey === lowerTarget || lowerKey.endsWith(`/${lowerTarget}`)) {
            return val;
        }
    }
    return undefined;
}

function parseIndexPersonLabel(rawPerson: string, channelId: string): {
    displayName: string;
    username?: string;
    isDeletedAccount: boolean;
} {
    const trimmed = rawPerson.trim();
    if (!trimmed) {
        return {
            displayName: `DM (${channelId})`,
            isDeletedAccount: false,
        };
    }

    const discrimMatch = DISCRIM_SUFFIX_RE.exec(trimmed);
    const basePart = discrimMatch ? discrimMatch[1].trim() : trimmed;
    const discrim = discrimMatch ? discrimMatch[2] : undefined;

    const isDeleted = isDeletedAccountUsername(trimmed)
        || isDeletedAccountUsername(basePart, discrim)
        || isDeletedAccountUsername(stripDmPrefix(basePart), discrim);

    let cleaned = trimmed;
    if (discrim === "0" || discrim === "0000") {
        cleaned = basePart;
    }
    cleaned = stripDmPrefix(cleaned);

    if (!cleaned) {
        cleaned = isDeleted ? "Deleted User" : `DM (${channelId})`;
    }

    return {
        displayName: cleaned,
        username: basePart || undefined,
        isDeletedAccount: isDeleted,
    };
}

function isPrivatePackageChannel(chMeta: any): { isDm: boolean; isGroupDm: boolean; } {
    if (!chMeta || typeof chMeta !== "object") {
        return { isDm: false, isGroupDm: false };
    }
    if (chMeta.guild?.id || chMeta.guild_id) {
        return { isDm: false, isGroupDm: false };
    }

    const rawType = chMeta.type;
    if (rawType === 3 || rawType === "GROUP_DM") {
        return { isDm: true, isGroupDm: true };
    }
    if (rawType === 1 || rawType === "DM") {
        return { isDm: true, isGroupDm: false };
    }
    if (rawType === undefined && Array.isArray(chMeta.recipients) && chMeta.recipients.length > 0) {
        return { isDm: true, isGroupDm: chMeta.recipients.length > 2 };
    }
    return { isDm: false, isGroupDm: false };
}

function extractRecipientId(recipients: unknown[], selfUserId?: string): string | undefined {
    const ids: string[] = [];
    for (const item of recipients) {
        if (typeof item === "string") {
            const trimmed = item.trim();
            if (isValidSnowflake(trimmed)) ids.push(trimmed);
        } else if (item && typeof item === "object") {
            const rawId = String((item as Record<string, unknown>).id ?? "").trim();
            if (isValidSnowflake(rawId)) ids.push(rawId);
        }
    }
    return ids.find(id => id !== selfUserId) ?? ids[0];
}

function formatRecipientLabel(item: unknown): { label: string; isDeleted: boolean; } {
    if (typeof item === "string") {
        const trimmed = item.trim();
        if (isValidSnowflake(trimmed)) return { label: "", isDeleted: false };
        const parsed = parseIndexPersonLabel(trimmed, "");
        return { label: parsed.displayName, isDeleted: parsed.isDeletedAccount };
    }
    if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        const username = typeof obj.username === "string" ? obj.username.trim() : "";
        const globalName = typeof obj.global_name === "string"
            ? obj.global_name.trim()
            : typeof obj.globalName === "string"
                ? obj.globalName.trim()
                : "";
        const discriminator = typeof obj.discriminator === "string" ? obj.discriminator.trim() : undefined;
        const isDeleted = isDeletedAccountUsername(username, discriminator)
            || isDeletedAccountUsername(globalName, discriminator);
        const label = stripDmPrefix(globalName || username);
        return { label, isDeleted };
    }
    return { label: "", isDeleted: false };
}

// Shared helper for parsing Discord Data Package messages/index.json entries
function parseIndexJsonDms(
    channelIndex: Record<string, unknown>,
    nowMs: number,
    skipIds?: { has: (id: string) => boolean; }
): ArchivedDmEntry[] {
    const results: ArchivedDmEntry[] = [];

    for (const [channelId, rawLabel] of Object.entries(channelIndex)) {
        if (skipIds?.has(channelId) || !isValidSnowflake(channelId) || typeof rawLabel !== "string") {
            continue;
        }

        const match = INDEX_DM_PREFIX_RE.exec(rawLabel.trim());
        if (!match) continue;

        const [, rawPerson] = match;
        const person = parseIndexPersonLabel(rawPerson, channelId);

        results.push({
            channelId,
            isGroupDm: false,
            displayName: person.displayName,
            username: person.username,
            isDeletedAccount: person.isDeletedAccount,
            lastActivityMs: 0,
            discoverySource: "data_package",
            discoveredAtMs: nowMs,
        });
    }

    return results;
}

function extractDmsFromIndexJsonText(jsonText: string): ArchivedDmEntry[] {
    let parsed: unknown;
    try {
        parsed = JSON.parse(jsonText);
    } catch {
        return [];
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return [];
    }

    return parseIndexJsonDms(parsed as Record<string, unknown>, Date.now());
}

// Extracts 1-on-1 DMs, Group DMs, deleted-account DMs, and recipient IDs from an
// official Discord Data Package .zip archive (filtered unzip so multi-GB zips stay fast)
function extractDmsFromDataPackageZip(zipBytes: Uint8Array): ArchivedDmEntry[] {
    const rawEntries = unzipSync(zipBytes, {
        filter: file => PACKAGE_ENTRY_FILTER_RE.test(file.name.replace(/\\/g, "/")),
    });
    const entries = normalizeZipEntries(rawEntries);
    const nowMs = Date.now();

    let selfUserId: string | undefined;
    const userBytes = findEntryIgnoreCase(entries, "account/user.json");
    if (userBytes) {
        try {
            const userJson = JSON.parse(strFromU8(userBytes));
            const rawId = userJson?.id != null ? String(userJson.id).trim() : "";
            if (isValidSnowflake(rawId)) {
                selfUserId = rawId;
            }
        } catch {
            // Optional metadata
        }
    }

    let channelIndex: Record<string, unknown> = {};
    const indexBytes = findEntryIgnoreCase(entries, "messages/index.json");
    if (indexBytes) {
        try {
            const parsedIndex = JSON.parse(strFromU8(indexBytes));
            if (parsedIndex && typeof parsedIndex === "object" && !Array.isArray(parsedIndex)) {
                channelIndex = parsedIndex as Record<string, unknown>;
            }
        } catch {
            // Fall back to channel.json files only
        }
    }

    const byId = new Map<string, ArchivedDmEntry>();

    for (const [path, bytes] of entries.entries()) {
        const match = CHANNEL_JSON_PATH_RE.exec(path);
        if (!match) continue;
        const [, channelId] = match;

        let chMeta: any;
        try {
            chMeta = JSON.parse(strFromU8(bytes));
        } catch {
            continue;
        }

        const flags = isPrivatePackageChannel(chMeta);
        if (!flags.isDm) continue;

        const indexLabel = typeof channelIndex[channelId] === "string"
            ? (channelIndex[channelId] as string).trim()
            : "";
        const recipients: unknown[] = Array.isArray(chMeta.recipients) ? chMeta.recipients : [];
        const recipientId = flags.isGroupDm ? undefined : extractRecipientId(recipients, selfUserId);

        let displayName = "";
        let username: string | undefined;
        let isDeletedAccount = false;

        if (flags.isGroupDm) {
            const rawChannelName = typeof chMeta.name === "string" ? stripDmPrefix(chMeta.name) : "";
            if (rawChannelName) {
                displayName = rawChannelName;
            } else if (indexLabel && !INDEX_DM_PREFIX_RE.test(indexLabel)) {
                displayName = stripDmPrefix(indexLabel);
            } else {
                const labels = recipients
                    .map(r => formatRecipientLabel(r).label)
                    .filter(Boolean)
                    .slice(0, 3);
                displayName = labels.length > 0 ? labels.join(", ") : `Group DM (${channelId})`;
            }
        } else {
            const dmMatch = INDEX_DM_PREFIX_RE.exec(indexLabel);
            if (dmMatch) {
                const [, rawPerson] = dmMatch;
                const parsed = parseIndexPersonLabel(rawPerson, channelId);
                displayName = parsed.displayName;
                username = parsed.username;
                isDeletedAccount = parsed.isDeletedAccount;
            } else if (typeof chMeta.name === "string" && chMeta.name.trim()) {
                const parsed = parseIndexPersonLabel(chMeta.name, channelId);
                displayName = parsed.displayName;
                username = parsed.username;
                isDeletedAccount = parsed.isDeletedAccount;
            } else {
                const peerInfos = recipients.map(formatRecipientLabel);
                const firstNamed = peerInfos.find(p => p.label);
                isDeletedAccount = peerInfos.some(p => p.isDeleted);
                if (firstNamed) {
                    displayName = firstNamed.label;
                } else if (isDeletedAccount) {
                    displayName = "Deleted User";
                } else {
                    displayName = `DM (${channelId})`;
                }
            }
        }

        const otherRecipientCount = recipients.length > 0
            ? recipients.filter(r => {
                if (!selfUserId) return true;
                if (typeof r === "string") return r.trim() !== selfUserId;
                if (r && typeof r === "object") return String((r as Record<string, unknown>).id ?? "") !== selfUserId;
                return true;
            }).length
            : 0;
        const groupMemberCount = flags.isGroupDm && otherRecipientCount > 0
            ? otherRecipientCount + (selfUserId ? 1 : 0)
            : undefined;

        byId.set(channelId, {
            channelId,
            isGroupDm: flags.isGroupDm,
            displayName,
            username,
            recipientId,
            groupMemberCount,
            isDeletedAccount,
            lastActivityMs: 0,
            discoverySource: "data_package",
            discoveredAtMs: nowMs,
        });
    }

    for (const entry of parseIndexJsonDms(channelIndex, nowMs, byId)) {
        byId.set(entry.channelId, entry);
    }

    return Array.from(byId.values());
}

// Imports a Discord Data Package (.zip or messages/index.json), merges into archiveStore,
// and returns structured counts and entries
export async function importDataPackageFile(file: File): Promise<DataPackageImportResult> {
    const lowerName = file.name.toLowerCase();
    let entries: ArchivedDmEntry[];

    if (lowerName.endsWith(".json")) {
        const jsonText = await file.text();
        entries = extractDmsFromIndexJsonText(jsonText);
    } else {
        const buffer = await file.arrayBuffer();
        entries = extractDmsFromDataPackageZip(new Uint8Array(buffer));
    }

    if (entries.length > 0) {
        mergeDiscoveredEntries(entries, { immediate: true });
        await flushArchivePersistence();
    }

    let deletedAccountsFound = 0;
    let groupDmsFound = 0;
    for (const entry of entries) {
        if (entry.isGroupDm) groupDmsFound++;
        else if (entry.isDeletedAccount) deletedAccountsFound++;
    }

    return {
        entries,
        totalFound: entries.length,
        deletedAccountsFound,
        groupDmsFound,
    };
}
