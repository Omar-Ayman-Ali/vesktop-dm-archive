/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { classes } from "@utils/misc";
import {
    React,
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "@webpack/common";

import { setArchiveScrollTop } from "../store/archiveStore";
import type { ArchivedDmEntry, ArchiveSortMode, ArchiveViewMode } from "../types";
import { formatYearLabel } from "../utils/snowflake";
import { ArchivedDmRow, SPLIT_ROW_HEIGHT, STAGE_ROW_HEIGHT } from "./ArchivedDmRow";
import { ArchiveIcon, ScanIcon, UploadIcon } from "./Icons";

const YEAR_HEADER_HEIGHT = 30;
const OVERSCAN_PX = 480;

type VirtualItem =
    | { kind: "year"; key: string; label: string; top: number; height: number }
    | {
          kind: "entry";
          key: string;
          entry: ArchivedDmEntry;
          entryIndex: number;
          top: number;
          height: number;
      };

export interface ArchiveListProps {
    entries: ArchivedDmEntry[];
    sortMode: ArchiveSortMode;
    viewMode: ArchiveViewMode;
    initialScrollTop: number;
    currentChannelId: string | null;
    focusedIndex: number;
    hasActiveFilter: boolean;
    scanActive: boolean;
    onFocusedIndexChange: (index: number) => void;
    onOpenEntry: (entry: ArchivedDmEntry) => void;
    onStartQuickScan: () => void;
    onOpenManage: () => void;
    onClearFilters: () => void;
}

function buildVirtualLayout(
    entries: ArchivedDmEntry[],
    sortMode: ArchiveSortMode,
    rowHeight: number,
): { items: VirtualItem[]; entryOffsets: number[]; totalHeight: number } {
    const items: VirtualItem[] = [];
    const entryOffsets: number[] = new Array(entries.length);
    const showYearDividers = sortMode === "recent" || sortMode === "oldest";

    let cursorTop = 6;
    let lastYear = "";

    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (showYearDividers) {
            const yearLabel = formatYearLabel(entry.lastActivityMs);
            if (yearLabel !== lastYear) {
                lastYear = yearLabel;
                items.push({
                    kind: "year",
                    key: `year:${yearLabel}`,
                    label: yearLabel,
                    top: cursorTop,
                    height: YEAR_HEADER_HEIGHT,
                });
                cursorTop += YEAR_HEADER_HEIGHT;
            }
        }

        entryOffsets[i] = cursorTop;
        items.push({
            kind: "entry",
            key: entry.channelId,
            entry,
            entryIndex: i,
            top: cursorTop,
            height: rowHeight,
        });
        cursorTop += rowHeight;
    }

    return {
        items,
        entryOffsets,
        totalHeight: cursorTop + 12,
    };
}

function findFirstVisibleIndex(items: VirtualItem[], minTop: number): number {
    let low = 0;
    let high = items.length - 1;
    let result = items.length;

    while (low <= high) {
        const mid = (low + high) >> 1;
        const item = items[mid];
        if (item.top + item.height >= minTop) {
            result = mid;
            high = mid - 1;
        } else {
            low = mid + 1;
        }
    }

    return result;
}

function ArchiveListInner({
    entries,
    sortMode,
    viewMode,
    initialScrollTop,
    currentChannelId,
    focusedIndex,
    hasActiveFilter,
    scanActive,
    onFocusedIndexChange,
    onOpenEntry,
    onStartQuickScan,
    onOpenManage,
    onClearFilters,
}: ArchiveListProps) {
    const scrollerRef = useRef<HTMLDivElement | null>(null);
    const [scrollTop, setScrollTop] = useState(initialScrollTop);
    const [viewportHeight, setViewportHeight] = useState(560);
    const restoredRef = useRef(false);

    const rowHeight = viewMode === "split" ? SPLIT_ROW_HEIGHT : STAGE_ROW_HEIGHT;

    const layout = useMemo(
        () => buildVirtualLayout(entries, sortMode, rowHeight),
        [entries, sortMode, rowHeight],
    );

    useLayoutEffect(() => {
        const el = scrollerRef.current;
        if (!el) return;

        const updateHeight = () => {
            if (el.clientHeight > 0) {
                setViewportHeight(el.clientHeight);
            }
        };
        updateHeight();

        if (!restoredRef.current) {
            restoredRef.current = true;
            if (initialScrollTop > 0) {
                el.scrollTop = initialScrollTop;
                setScrollTop(initialScrollTop);
            }
        }

        if (typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver(updateHeight);
        observer.observe(el);
        return () => observer.disconnect();
    }, [initialScrollTop]);

    // Ensure keyboard-focused row stays smoothly inside the viewport
    useEffect(() => {
        if (focusedIndex < 0 || focusedIndex >= layout.entryOffsets.length) return;
        const el = scrollerRef.current;
        if (!el) return;

        const itemTop = layout.entryOffsets[focusedIndex];
        const itemBottom = itemTop + rowHeight;
        const viewTop = el.scrollTop;
        const viewBottom = viewTop + el.clientHeight;

        if (itemTop < viewTop + 8) {
            const nextTop = Math.max(0, itemTop - 8);
            el.scrollTop = nextTop;
            setScrollTop(nextTop);
            setArchiveScrollTop(nextTop);
        } else if (itemBottom > viewBottom - 8) {
            const nextTop = Math.max(0, itemBottom - el.clientHeight + 8);
            el.scrollTop = nextTop;
            setScrollTop(nextTop);
            setArchiveScrollTop(nextTop);
        }
    }, [focusedIndex, layout.entryOffsets, rowHeight]);

    const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
        const nextTop = e.currentTarget.scrollTop;
        setScrollTop(nextTop);
        setArchiveScrollTop(nextTop);
    }, []);

    if (entries.length === 0) {
        return (
            <div
                className={classes(
                    "vc-da-empty-panel",
                    viewMode === "split" && "vc-da-empty-panel-split",
                )}
            >
                <div className="vc-da-empty-icon-wrap">
                    <ArchiveIcon width={28} height={28} />
                </div>
                <div className="vc-da-empty-heading">
                    {hasActiveFilter
                        ? "No archived DMs match your filter"
                        : scanActive
                          ? "Scanning your DM history..."
                          : "Find your closed, old and deleted DMs"}
                </div>
                <div className="vc-da-empty-sub">
                    {hasActiveFilter
                        ? "Clear the search or switch back to All."
                        : "Scanning only reads. It never changes or closes your open DMs."}
                </div>
                <div className="vc-da-empty-actions">
                    {hasActiveFilter ? (
                        <Button variant="secondary" size="small" onClick={onClearFilters}>
                            Clear filters
                        </Button>
                    ) : (
                        <>
                            {!scanActive && (
                                <Button variant="primary" size="small" onClick={onStartQuickScan}>
                                    <span className="vc-da-btn-inline">
                                        <ScanIcon width={16} height={16} />
                                        <span>Scan my DMs</span>
                                    </span>
                                </Button>
                            )}
                            <Button variant="secondary" size="small" onClick={onOpenManage}>
                                <span className="vc-da-btn-inline">
                                    <UploadIcon width={16} height={16} />
                                    <span>Import or add by ID</span>
                                </span>
                            </Button>
                        </>
                    )}
                </div>
            </div>
        );
    }

    const minTop = Math.max(0, scrollTop - OVERSCAN_PX);
    const maxBottom = scrollTop + viewportHeight + OVERSCAN_PX;
    const startIdx = findFirstVisibleIndex(layout.items, minTop);
    const visibleItems: VirtualItem[] = [];

    for (let i = startIdx; i < layout.items.length; i++) {
        const item = layout.items[i];
        if (item.top > maxBottom) break;
        visibleItems.push(item);
    }

    return (
        <div
            ref={scrollerRef}
            className="vc-da-list-scroller"
            role="listbox"
            aria-label="Archived direct messages"
            onScroll={handleScroll}
        >
            <div className="vc-da-list-canvas" style={{ height: `${layout.totalHeight}px` }}>
                {visibleItems.map(item => {
                    if (item.kind === "year") {
                        return (
                            <div
                                key={item.key}
                                className="vc-da-year-divider"
                                style={{
                                    transform: `translate3d(0, ${item.top}px, 0)`,
                                    height: `${item.height}px`,
                                }}
                                aria-hidden="true"
                            >
                                <span className="vc-da-year-label">{item.label}</span>
                                <span className="vc-da-year-line" />
                            </div>
                        );
                    }

                    return (
                        <div
                            key={item.key}
                            className="vc-da-virtual-slot"
                            style={{
                                transform: `translate3d(0, ${item.top}px, 0)`,
                                height: `${item.height}px`,
                            }}
                        >
                            <ArchivedDmRow
                                entry={item.entry}
                                viewMode={viewMode}
                                groupedByYear={sortMode === "recent" || sortMode === "oldest"}
                                isCurrentChannel={currentChannelId === item.entry.channelId}
                                isKeyboardFocused={focusedIndex === item.entryIndex}
                                onHoverFocus={() => onFocusedIndexChange(item.entryIndex)}
                                onOpenEntry={onOpenEntry}
                            />
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

export function ArchiveList(props: ArchiveListProps) {
    return (
        <ErrorBoundary>
            <ArchiveListInner {...props} />
        </ErrorBoundary>
    );
}
