/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export interface CaptchaOrAuthBlockResult {
    blocked: boolean;
    reason?: string;
}

export function readHeaderValue(headers: unknown, headerName: string): string | undefined {
    if (!headers || typeof headers !== "object") return undefined;
    const record = headers as Record<string, unknown>;
    if (typeof record.get === "function") {
        const val = (record.get as (name: string) => unknown)(headerName);
        return val == null ? undefined : String(val);
    }
    const target = headerName.toLowerCase();
    for (const [key, val] of Object.entries(record)) {
        if (key.toLowerCase() === target && val != null) {
            return String(val);
        }
    }
    return undefined;
}

export function extractHttpStatus(err: unknown): number | null {
    if (!err || typeof err !== "object") return null;
    const record = err as Record<string, any>;
    const raw = record.status ?? record.statusCode ?? record.body?.status;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

export function extractErrorCode(err: unknown): number | null {
    if (!err || typeof err !== "object") return null;
    const record = err as Record<string, any>;
    const raw = record.body?.code ?? record.code;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

export function extractRetryAfterMs(err: unknown): number | null {
    if (!err || typeof err !== "object") return null;
    const record = err as Record<string, any>;

    const bodyRetry = Number(record.body?.retry_after ?? record.retry_after);
    if (Number.isFinite(bodyRetry) && bodyRetry > 0) {
        return Math.ceil(bodyRetry * 1000);
    }

    const headers = record.headers ?? record.header;
    const headerRetryRaw = readHeaderValue(headers, "retry-after")
        ?? readHeaderValue(headers, "x-ratelimit-reset-after");
    if (headerRetryRaw !== undefined) {
        const headerRetry = Number(headerRetryRaw);
        if (Number.isFinite(headerRetry) && headerRetry > 0) {
            return Math.ceil(headerRetry * 1000);
        }
    }

    return null;
}

export function isCaptchaOrAuthBlock(err: unknown): CaptchaOrAuthBlockResult {
    if (!err || typeof err !== "object") {
        return { blocked: false };
    }

    const record = err as Record<string, any>;
    const captchaKey = record.body?.captcha_key ?? record.captcha_key;
    if ((Array.isArray(captchaKey) && captchaKey.length > 0)
        || (typeof captchaKey === "string" && captchaKey.length > 0)) {
        return {
            blocked: true,
            reason: "Discord requested a CAPTCHA verification challenge.",
        };
    }

    const status = extractHttpStatus(err);
    if (status === 401) {
        return {
            blocked: true,
            reason: "Discord returned 401 Unauthorized.",
        };
    }

    const code = extractErrorCode(err);
    if (code === 40002) {
        return {
            blocked: true,
            reason: "Discord requires account verification (error code 40002).",
        };
    }

    return { blocked: false };
}
