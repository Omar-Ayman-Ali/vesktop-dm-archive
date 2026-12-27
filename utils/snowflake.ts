/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { SnowflakeUtils } from "@webpack/common";

export const DISCORD_EPOCH = 1420070400000n;
const DISCORD_EPOCH_MS = Number(DISCORD_EPOCH);
const MAX_UINT64 = 18446744073709551615n;
const SNOWFLAKE_RE = /^\d{17,20}$/;
const DIGITS_RE = /^\d+$/;
const MENTION_RE = /^<(?:@!?|#)(\d{17,20})>$/;

const SHORT_MONTHS = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

export function isValidSnowflake(id: string): boolean {
    if (typeof id !== "string" || !SNOWFLAKE_RE.test(id)) return false;
    try {
        const val = BigInt(id);
        return val >= 0n && val <= MAX_UINT64;
    } catch {
        return false;
    }
}

export function dateToSnowflake(date: Date | number | string): string {
    let ms: number;
    if (date instanceof Date) {
        ms = date.getTime();
    } else if (typeof date === "number") {
        ms = date;
    } else {
        const trimmed = date.trim();
        ms = DIGITS_RE.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
    }

    if (!Number.isFinite(ms)) return "0";
    const flooredMs = Math.floor(ms);
    if (flooredMs <= DISCORD_EPOCH_MS) return "0";

    try {
        if (typeof SnowflakeUtils?.fromTimestamp === "function") {
            const generated = SnowflakeUtils.fromTimestamp(flooredMs);
            if (typeof generated === "string" && DIGITS_RE.test(generated)) {
                return generated;
            }
        }
    } catch {
        // Fall back to pure-BigInt conversion when SnowflakeUtils is unavailable
    }

    return ((BigInt(flooredMs) - DISCORD_EPOCH) << 22n).toString();
}

export function snowflakeToTimestamp(id: string): number {
    if (!isValidSnowflake(id)) return 0;

    try {
        if (typeof SnowflakeUtils?.extractTimestamp === "function") {
            const extracted = SnowflakeUtils.extractTimestamp(id);
            if (typeof extracted === "number" && Number.isFinite(extracted) && extracted > 0) {
                return extracted;
            }
        }
    } catch {
        // Fall back to pure-BigInt extraction when SnowflakeUtils is unavailable
    }

    try {
        return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
    } catch {
        return 0;
    }
}

export function compareSnowflakes(a: string, b: string): number {
    if (a === b) return 0;

    if (DIGITS_RE.test(a) && DIGITS_RE.test(b)) {
        try {
            if (typeof SnowflakeUtils?.compare === "function") {
                const diff = SnowflakeUtils.compare(a, b);
                if (typeof diff === "number" && Number.isFinite(diff)) {
                    if (diff < 0) return -1;
                    if (diff > 0) return 1;
                    return 0;
                }
            }
        } catch {
            // Fall back to BigInt comparison when SnowflakeUtils is unavailable
        }

        try {
            const bigA = BigInt(a);
            const bigB = BigInt(b);
            if (bigA < bigB) return -1;
            if (bigA > bigB) return 1;
            return 0;
        } catch {
            // Fall through to string comparison
        }
    }

    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
}

// Extracts unique valid snowflakes from raw IDs or Discord user/channel mentions
export function parseBulkDiscordIds(input: string): string[] {
    if (!input || typeof input !== "string") return [];
    const tokens = input.split(/[\s,;]+/);
    const seen = new Set<string>();
    const result: string[] = [];

    for (const rawToken of tokens) {
        const token = rawToken.trim();
        if (!token) continue;

        let candidate: string | null = null;
        if (isValidSnowflake(token)) {
            candidate = token;
        } else {
            const mentionMatch = MENTION_RE.exec(token);
            if (mentionMatch) {
                const [, captured] = mentionMatch;
                if (isValidSnowflake(captured)) {
                    candidate = captured;
                }
            }
        }

        if (candidate && !seen.has(candidate)) {
            seen.add(candidate);
            result.push(candidate);
        }
    }

    return result;
}

// Compact label: "Today", "Mar 12" (same year), or "2021" (older years)
export function formatCompactDate(timestampMs: number, nowMs: number = Date.now()): string {
    if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
    const target = new Date(timestampMs);
    if (Number.isNaN(target.getTime())) return "";

    const now = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
    const targetYear = target.getFullYear();
    const nowYear = now.getFullYear();

    if (targetYear === nowYear) {
        if (target.getMonth() === now.getMonth() && target.getDate() === now.getDate()) {
            return "Today";
        }
        return `${SHORT_MONTHS[target.getMonth()]} ${target.getDate()}`;
    }

    return String(targetYear);
}

// Readable exact date and time for tooltips and detail views
export function formatExactDate(timestampMs: number): string {
    if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
    const target = new Date(timestampMs);
    if (Number.isNaN(target.getTime())) return "";

    try {
        return new Intl.DateTimeFormat(undefined, {
            dateStyle: "medium",
            timeStyle: "short",
        }).format(target);
    } catch {
        return target.toLocaleString();
    }
}

// Year section divider label ("2026", "2025", ..., or "Unknown Date")
export function formatYearLabel(timestampMs: number): string {
    if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "Unknown Date";
    const target = new Date(timestampMs);
    if (Number.isNaN(target.getTime())) return "Unknown Date";
    return String(target.getFullYear());
}
