/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { sleep as vencordSleep } from "@utils/misc";

import type { ScanPhase } from "../types";
import {
    extractHttpStatus,
    extractRetryAfterMs,
    isCaptchaOrAuthBlock,
    readHeaderValue,
} from "./httpErrors";

export const HARD_MIN_SEARCH_DELAY_MS = 500;
export const DEFAULT_SEARCH_DELAY_MS = 600;

const SLEEP_CHUNK_MS = 100;

export interface ReadRateLimiterConfig {
    searchDelayMs: number;
    enableJitter: boolean;
    jitterMaxMs: number;
    maxRetries: number;
}

export const DEFAULT_READ_RATE_LIMIT_CONFIG: ReadRateLimiterConfig = {
    searchDelayMs: DEFAULT_SEARCH_DELAY_MS,
    enableJitter: true,
    jitterMaxMs: 200,
    maxRetries: 5,
};

export interface ReadRateLimiterHooks {
    signal?: AbortSignal;
    onPhaseChange?: (phase: ScanPhase, detail?: { waitRemainingMs?: number; attempt?: number; }) => void;
    onRateLimitHit?: (waitMs: number, attempt: number, isGlobal: boolean) => void;
    onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface ParsedRateLimitError {
    isRateLimit: boolean;
    retryAfterMs: number;
    isGlobal: boolean;
    status?: number;
}

export interface RateLimitHeadersInfo {
    remaining?: number;
    resetAfterMs?: number;
    bucket?: string;
}

export interface ReadRateLimiter {
    now: () => number;
    nextJitter: () => number;
    updateConfig: (next: Partial<ReadRateLimiterConfig>) => void;
    getConfig: () => ReadRateLimiterConfig;
    isPaused: () => boolean;
    pause: () => void;
    resume: () => void;
    resetPacing: () => void;
    sleepSafe: (totalMs: number, hooks?: ReadRateLimiterHooks) => Promise<void>;
    waitWhilePaused: (hooks?: ReadRateLimiterHooks) => Promise<void>;
    waitForNextSlot: (hooks?: ReadRateLimiterHooks) => Promise<void>;
    markCompleted: () => void;
    executeWithBackoff: <T>(fn: () => Promise<T>, hooks?: ReadRateLimiterHooks) => Promise<T>;
}

export interface ConcurrentReadOptions {
    limiter?: ReadRateLimiter;
    concurrency?: number;
    globalGapMs?: number;
    bucketGapMs?: number;
    maxRetries?: number;
}

export interface ConcurrentReadScheduler {
    reset: () => void;
    execute: <T>(bucketKey: string, fn: () => Promise<T>, hooks?: ReadRateLimiterHooks) => Promise<T>;
}

function safeSleep(ms: number): Promise<void> {
    if (typeof vencordSleep === "function") {
        return vencordSleep(ms);
    }
    return new Promise(resolve => setTimeout(resolve, ms));
}

export function createJobAbortedError(message = "Operation cancelled by user"): Error {
    const err = new Error(message);
    err.name = "JobAbortedError";
    return err;
}

export function isJobAbortedError(err: unknown): boolean {
    return Boolean(err && typeof err === "object" && (err as { name?: unknown; }).name === "JobAbortedError");
}

// Extracts Discord bucket headers from a RestAPI response object
export function parseRateLimitHeaders(res: unknown): RateLimitHeadersInfo {
    if (!res || typeof res !== "object") return {};
    const record = res as Record<string, unknown>;
    const headers = record.headers ?? record.header;
    if (!headers || typeof headers !== "object") return {};

    const remRaw = readHeaderValue(headers, "x-ratelimit-remaining");
    const resetRaw = readHeaderValue(headers, "x-ratelimit-reset-after");
    const bucket = readHeaderValue(headers, "x-ratelimit-bucket");

    const remNum = remRaw !== undefined ? Number(remRaw) : NaN;
    const resetSec = resetRaw !== undefined ? Number(resetRaw) : NaN;

    return {
        remaining: Number.isFinite(remNum) ? remNum : undefined,
        resetAfterMs: Number.isFinite(resetSec) && resetSec > 0 ? Math.ceil(resetSec * 1000) : undefined,
        bucket: bucket || undefined,
    };
}

export function sanitizeReadRateLimitConfig(partial?: Partial<ReadRateLimiterConfig>): ReadRateLimiterConfig {
    const merged: ReadRateLimiterConfig = {
        ...DEFAULT_READ_RATE_LIMIT_CONFIG,
        ...partial,
    };
    return {
        searchDelayMs: Math.max(
            HARD_MIN_SEARCH_DELAY_MS,
            Number.isFinite(merged.searchDelayMs) ? merged.searchDelayMs : DEFAULT_READ_RATE_LIMIT_CONFIG.searchDelayMs
        ),
        enableJitter: Boolean(merged.enableJitter),
        jitterMaxMs: Math.max(0, Math.min(10000, Number.isFinite(merged.jitterMaxMs) ? merged.jitterMaxMs : 200)),
        maxRetries: Math.max(1, Math.min(20, Math.floor(Number.isFinite(merged.maxRetries) ? merged.maxRetries : 5))),
    };
}

// Parses Discord RestAPI / HTTP 429 error shapes to extract retry_after in ms
export function parseRateLimitError(err: unknown): ParsedRateLimitError {
    if (!err || typeof err !== "object") {
        return { isRateLimit: false, retryAfterMs: 0, isGlobal: false };
    }

    const record = err as Record<string, any>;
    const status = extractHttpStatus(err);
    const retryAfterMs = extractRetryAfterMs(err);
    const bodyRetry = record.body?.retry_after ?? record.retry_after;
    const isGlobal = Boolean(record.body?.global ?? record.global);

    if (status === 429 || (status === null && typeof bodyRetry === "number" && bodyRetry > 0)) {
        return {
            isRateLimit: true,
            retryAfterMs: retryAfterMs ?? 2000,
            isGlobal,
            status: status ?? 429,
        };
    }

    return {
        isRateLimit: false,
        retryAfterMs: 0,
        isGlobal: false,
        status: status ?? undefined,
    };
}

export function isCaptchaOrAuthBlockError(err: unknown): boolean {
    return isCaptchaOrAuthBlock(err).blocked;
}

// Safe pacing scheduler for read-only discovery requests with a hard >= 500ms
// start-to-start floor, randomized jitter, pause/resume, abort, HTTP 202 warmup,
// and HTTP 429 exponential backoff
export function createReadRateLimiter(initialConfig?: Partial<ReadRateLimiterConfig>): ReadRateLimiter {
    let config = sanitizeReadRateLimitConfig(initialConfig);
    let lastStartTimestamp = 0;
    let searchCooldownUntil = 0;
    let paused = false;

    function now(): number {
        return Date.now();
    }

    function checkAborted(signal?: AbortSignal): void {
        if (signal?.aborted) {
            throw createJobAbortedError();
        }
    }

    function computeJitter(): number {
        if (!config.enableJitter || config.jitterMaxMs <= 0) return 0;
        return Math.round(Math.random() * config.jitterMaxMs);
    }

    // Hard >= 500ms floor is enforced unconditionally regardless of remaining tokens
    function getRequiredDelay(): number {
        return Math.max(HARD_MIN_SEARCH_DELAY_MS, config.searchDelayMs) + computeJitter();
    }

    async function waitIfPaused(hooks?: ReadRateLimiterHooks): Promise<void> {
        if (!paused) return;
        hooks?.onPhaseChange?.("paused");
        while (paused) {
            checkAborted(hooks?.signal);
            await safeSleep(SLEEP_CHUNK_MS);
        }
        hooks?.onPhaseChange?.("running");
    }

    async function sleepInterruptible(
        totalMs: number,
        hooks?: ReadRateLimiterHooks,
        onTick?: (remainingMs: number) => void
    ): Promise<void> {
        let remaining = Math.max(0, totalMs);
        while (remaining > 0) {
            checkAborted(hooks?.signal);

            if (paused) {
                hooks?.onPhaseChange?.("paused", { waitRemainingMs: remaining });
                while (paused) {
                    checkAborted(hooks?.signal);
                    await safeSleep(SLEEP_CHUNK_MS);
                }
                hooks?.onPhaseChange?.("running");
            }

            const before = now();
            const step = Math.min(SLEEP_CHUNK_MS, remaining);
            await safeSleep(step);
            const elapsed = Math.max(step, now() - before);
            remaining = Math.max(0, remaining - elapsed);
            onTick?.(remaining);
        }
    }

    async function waitForNextSlot(hooks?: ReadRateLimiterHooks): Promise<void> {
        checkAborted(hooks?.signal);
        await waitIfPaused(hooks);

        const current = now();
        let waitUntil = current;

        if (lastStartTimestamp > 0) {
            waitUntil = Math.max(waitUntil, lastStartTimestamp + getRequiredDelay());
        }
        if (searchCooldownUntil > current) {
            waitUntil = Math.max(waitUntil, searchCooldownUntil);
        }

        const remaining = waitUntil - current;
        if (remaining > 0) {
            await sleepInterruptible(remaining, hooks);
        }

        await waitIfPaused(hooks);
        checkAborted(hooks?.signal);
    }

    async function executeWithBackoff<T>(
        fn: () => Promise<T>,
        hooks?: ReadRateLimiterHooks
    ): Promise<T> {
        let attempt = 0;

        while (true) {
            await waitForNextSlot(hooks);
            // Pace from request start so RTT does not double-penalize spacing
            lastStartTimestamp = now();

            try {
                const result = await fn();
                const finishedAt = now();

                const hdr = parseRateLimitHeaders(result);
                if (typeof hdr.remaining === "number" && hdr.remaining <= 0 && hdr.resetAfterMs && hdr.resetAfterMs > 0) {
                    searchCooldownUntil = Math.max(searchCooldownUntil, finishedAt + hdr.resetAfterMs + 80);
                }

                // Discord search endpoints return 202 Accepted while an index is warming up
                if (extractHttpStatus(result) === 202) {
                    attempt++;
                    if (attempt > config.maxRetries) {
                        throw new Error("Discord search index is still warming up (202 Accepted). Please retry shortly.");
                    }
                    const warmupMs = extractRetryAfterMs(result) ?? 2000;
                    const waitMs = Math.max(1000, warmupMs + computeJitter());
                    searchCooldownUntil = Math.max(searchCooldownUntil, now() + waitMs);
                    hooks?.onLog?.("warn", `Discord search index warming up (202). Waiting ${(waitMs / 1000).toFixed(1)}s...`);
                    hooks?.onPhaseChange?.("rate_limited", { waitRemainingMs: waitMs, attempt });
                    await sleepInterruptible(waitMs, hooks, rem => {
                        hooks?.onPhaseChange?.("rate_limited", { waitRemainingMs: rem, attempt });
                    });
                    hooks?.onPhaseChange?.("running", { waitRemainingMs: 0 });
                    continue;
                }

                return result;
            } catch (err: unknown) {
                if (isJobAbortedError(err) || hooks?.signal?.aborted) {
                    throw createJobAbortedError();
                }

                if (isCaptchaOrAuthBlock(err).blocked) {
                    throw err;
                }

                const rl = parseRateLimitError(err);
                if (rl.isRateLimit && attempt < config.maxRetries) {
                    attempt++;
                    const backoffFactor = attempt > 1 ? Math.pow(1.5, attempt - 1) : 1;
                    const waitMs = Math.ceil(rl.retryAfterMs * backoffFactor) + 500 + computeJitter();
                    searchCooldownUntil = Math.max(searchCooldownUntil, now() + waitMs);

                    hooks?.onRateLimitHit?.(waitMs, attempt, rl.isGlobal);
                    hooks?.onLog?.(
                        "warn",
                        `Hit ${rl.isGlobal ? "global " : ""}rate limit (429). Backing off ${(waitMs / 1000).toFixed(2)}s (attempt ${attempt}/${config.maxRetries}).`
                    );
                    hooks?.onPhaseChange?.("rate_limited", { waitRemainingMs: waitMs, attempt });

                    await sleepInterruptible(waitMs, hooks, rem => {
                        hooks?.onPhaseChange?.("rate_limited", { waitRemainingMs: rem, attempt });
                    });
                    hooks?.onPhaseChange?.("running", { waitRemainingMs: 0 });
                    continue;
                }

                throw err;
            }
        }
    }

    return {
        now,
        nextJitter: computeJitter,
        updateConfig(next: Partial<ReadRateLimiterConfig>) {
            config = sanitizeReadRateLimitConfig({ ...config, ...next });
        },
        getConfig(): ReadRateLimiterConfig {
            return { ...config };
        },
        isPaused(): boolean {
            return paused;
        },
        pause() {
            paused = true;
        },
        resume() {
            paused = false;
        },
        resetPacing() {
            lastStartTimestamp = 0;
            searchCooldownUntil = 0;
            paused = false;
        },
        async sleepSafe(totalMs: number, hooks?: ReadRateLimiterHooks): Promise<void> {
            await sleepInterruptible(totalMs, hooks);
        },
        async waitWhilePaused(hooks?: ReadRateLimiterHooks): Promise<void> {
            checkAborted(hooks?.signal);
            await waitIfPaused(hooks);
        },
        waitForNextSlot,
        markCompleted() {
            lastStartTimestamp = now();
        },
        executeWithBackoff,
    };
}

function isReadRateLimiter(value: unknown): value is ReadRateLimiter {
    return Boolean(value && typeof value === "object" && typeof (value as ReadRateLimiter).executeWithBackoff === "function");
}

// Coordinates parallel read-only GET requests across independent Discord channel buckets
export function createConcurrentReadScheduler(
    limiterOrOptions?: ReadRateLimiter | ConcurrentReadOptions,
    maybeOptions?: ConcurrentReadOptions
): ConcurrentReadScheduler {
    const options: ConcurrentReadOptions | undefined = isReadRateLimiter(limiterOrOptions)
        ? maybeOptions
        : limiterOrOptions;
    const limiter: ReadRateLimiter = isReadRateLimiter(limiterOrOptions)
        ? limiterOrOptions
        : options?.limiter ?? createReadRateLimiter();

    const globalGapMs = Math.max(10, options?.globalGapMs ?? 70);
    const bucketGapMs = Math.max(0, options?.bucketGapMs ?? 80);
    const maxRetries = Math.max(1, options?.maxRetries ?? limiter.getConfig().maxRetries);

    let globalNextAt = 0;
    let globalBackoffUntil = 0;
    const bucketWaitUntil = new Map<string, number>();

    function pruneExpiredBuckets(current: number): void {
        if (bucketWaitUntil.size < 1000) return;
        for (const [key, until] of bucketWaitUntil.entries()) {
            if (until <= current) {
                bucketWaitUntil.delete(key);
            }
        }
    }

    return {
        reset() {
            globalNextAt = 0;
            globalBackoffUntil = 0;
            bucketWaitUntil.clear();
        },
        async execute<T>(
            bucketKey: string,
            fn: () => Promise<T>,
            hooks?: ReadRateLimiterHooks
        ): Promise<T> {
            let attempt = 0;

            while (true) {
                while (true) {
                    await limiter.waitWhilePaused(hooks);
                    const current = limiter.now();
                    const bucketAt = bucketWaitUntil.get(bucketKey) ?? 0;
                    const waitUntil = Math.max(globalBackoffUntil, bucketAt, globalNextAt);

                    if (waitUntil > current) {
                        await limiter.sleepSafe(waitUntil - current, hooks);
                        continue;
                    }

                    globalNextAt = current + globalGapMs;
                    if (bucketGapMs > 0) {
                        bucketWaitUntil.set(bucketKey, current + bucketGapMs);
                    }
                    pruneExpiredBuckets(current);
                    break;
                }

                try {
                    const result = await fn();
                    const finishedAt = limiter.now();
                    const hdr = parseRateLimitHeaders(result);
                    if (typeof hdr.remaining === "number" && hdr.remaining <= 0 && hdr.resetAfterMs && hdr.resetAfterMs > 0) {
                        const prev = bucketWaitUntil.get(bucketKey) ?? 0;
                        bucketWaitUntil.set(bucketKey, Math.max(prev, finishedAt + hdr.resetAfterMs + 80));
                    }
                    return result;
                } catch (err: unknown) {
                    if (isJobAbortedError(err) || hooks?.signal?.aborted) {
                        throw createJobAbortedError();
                    }

                    if (isCaptchaOrAuthBlock(err).blocked) {
                        throw err;
                    }

                    const rl = parseRateLimitError(err);
                    if (rl.isRateLimit && attempt < maxRetries) {
                        attempt++;
                        const backoffFactor = attempt > 1 ? Math.pow(1.5, attempt - 1) : 1;
                        const waitMs = Math.ceil(rl.retryAfterMs * backoffFactor) + 400 + Math.min(limiter.nextJitter(), 150);
                        const until = limiter.now() + waitMs;

                        bucketWaitUntil.set(bucketKey, Math.max(bucketWaitUntil.get(bucketKey) ?? 0, until));
                        globalBackoffUntil = Math.max(
                            globalBackoffUntil,
                            rl.isGlobal ? until : limiter.now() + Math.min(waitMs, 1000)
                        );

                        hooks?.onRateLimitHit?.(waitMs, attempt, rl.isGlobal);
                        hooks?.onLog?.(
                            "warn",
                            `Hit ${rl.isGlobal ? "global " : ""}rate limit (429) on read. Backing off ${(waitMs / 1000).toFixed(2)}s (attempt ${attempt}/${maxRetries}).`
                        );
                        hooks?.onPhaseChange?.("rate_limited", { waitRemainingMs: waitMs, attempt });
                        await limiter.sleepSafe(waitMs, hooks);
                        hooks?.onPhaseChange?.("running", { waitRemainingMs: 0 });
                        continue;
                    }

                    throw err;
                }
            }
        },
    };
}

export async function runWithConcurrency<T>(
    items: readonly T[],
    concurrency: number,
    signal: AbortSignal | undefined,
    worker: (item: T, index: number) => Promise<void>
): Promise<void> {
    if (items.length === 0) return;
    const workerCount = Math.max(1, Math.min(Math.floor(concurrency), items.length));
    let nextIndex = 0;

    const runWorker = async () => {
        while (nextIndex < items.length) {
            if (signal?.aborted) {
                throw createJobAbortedError();
            }
            const idx = nextIndex++;
            if (idx >= items.length) break;
            await worker(items[idx], idx);
        }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}
