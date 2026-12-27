/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { OptionType } from "@utils/types";

import type { ArchiveViewMode, DiscoveryDepth } from "./types";
import { DEFAULT_SEARCH_DELAY_MS, HARD_MIN_SEARCH_DELAY_MS } from "./utils/rateLimiter";

export const MAX_SEARCH_DELAY_MS = 30000;
export const DEFAULT_MAX_CACHED_DMS = 10000;
export const MIN_MAX_CACHED_DMS = 100;
export const MAX_MAX_CACHED_DMS = 100000;

export const settings = definePluginSettings({
    showSidebarNavButton: {
        type: OptionType.BOOLEAN,
        description: "Show the DM Archive navigation button under Friends in the DM sidebar",
        default: true,
    },
    showTitlebarButton: {
        type: OptionType.BOOLEAN,
        description: "Show a quick-toggle DM Archive icon in the top titlebar",
        default: true,
    },
    defaultViewMode: {
        type: OptionType.SELECT,
        description: "Default layout when opening the DM Archive workspace",
        options: [
            { label: "Full Stage", value: "stage", default: true },
            { label: "Split View", value: "split" },
        ],
    },
    closeOnChatOpen: {
        type: OptionType.BOOLEAN,
        description: "Close Full Stage mode after opening an archived DM (Split View stays docked)",
        default: true,
    },
    enableShortcut: {
        type: OptionType.BOOLEAN,
        description: "Enable Ctrl+Shift+A keyboard shortcut to toggle the DM Archive workspace",
        default: true,
    },
    autoSeedFromLocalStores: {
        type: OptionType.BOOLEAN,
        description: "Automatically seed from local Discord disk cache, ReadStateStore, and MessageManager cache on startup (no network calls)",
        default: true,
    },
    keepClickedInPlace: {
        type: OptionType.BOOLEAN,
        description: "Keep clicked archived DMs inside the archive list while browsing so your scroll position never jumps",
        default: true,
    },
    showDateLabels: {
        type: OptionType.BOOLEAN,
        description: "Show relative year/date badge (e.g., 2021, Mar 24) on archived DM rows",
        default: true,
    },
    showSourceBadges: {
        type: OptionType.BOOLEAN,
        description: "Show Deleted / Group / Closed pills on archived DM rows",
        default: true,
    },
    defaultScanDepth: {
        type: OptionType.SELECT,
        description: "Default scan depth for cross-DM timeline discovery",
        options: [
            { label: "Fast (~10–25s)", value: "fast", default: true },
            { label: "Deep (~45–110s)", value: "deep" },
            { label: "Exhaustive", value: "exhaustive" },
        ],
    },
    searchDelayMs: {
        type: OptionType.NUMBER,
        description: "Minimum delay between timeline search requests in milliseconds (minimum 500ms)",
        default: DEFAULT_SEARCH_DELAY_MS,
        min: HARD_MIN_SEARCH_DELAY_MS,
        max: MAX_SEARCH_DELAY_MS,
        isValid(value: number) {
            if (!Number.isFinite(value)) return "Enter a valid number in milliseconds.";
            if (value < HARD_MIN_SEARCH_DELAY_MS) return `Delay must be at least ${HARD_MIN_SEARCH_DELAY_MS}ms.`;
            if (value > MAX_SEARCH_DELAY_MS) return `Delay must be at most ${MAX_SEARCH_DELAY_MS}ms.`;
            return true;
        },
    },
    maxCachedDms: {
        type: OptionType.NUMBER,
        description: "Maximum archived DMs persisted in IndexedDB",
        default: DEFAULT_MAX_CACHED_DMS,
        min: MIN_MAX_CACHED_DMS,
        max: MAX_MAX_CACHED_DMS,
        isValid(value: number) {
            if (!Number.isFinite(value)) return "Enter a valid number.";
            if (value < MIN_MAX_CACHED_DMS) return `Limit must be at least ${MIN_MAX_CACHED_DMS}.`;
            if (value > MAX_MAX_CACHED_DMS) return `Limit must be at most ${MAX_MAX_CACHED_DMS}.`;
            return true;
        },
    },
});

export function getClampedSearchDelayMs(): number {
    const raw = Number(settings.store.searchDelayMs);
    if (!Number.isFinite(raw)) return DEFAULT_SEARCH_DELAY_MS;
    return Math.min(MAX_SEARCH_DELAY_MS, Math.max(HARD_MIN_SEARCH_DELAY_MS, Math.round(raw)));
}

export function getDefaultScanDepth(): DiscoveryDepth {
    const val = settings.store.defaultScanDepth;
    if (val === "fast" || val === "deep" || val === "exhaustive") {
        return val;
    }
    return "fast";
}

export function getDefaultViewMode(): ArchiveViewMode {
    const val = settings.store.defaultViewMode;
    if (val === "stage" || val === "split") {
        return val;
    }
    return "stage";
}

export function getMaxCachedDms(): number {
    const raw = Number(settings.store.maxCachedDms);
    if (!Number.isFinite(raw)) return DEFAULT_MAX_CACHED_DMS;
    return Math.min(MAX_MAX_CACHED_DMS, Math.max(MIN_MAX_CACHED_DMS, Math.floor(raw)));
}
