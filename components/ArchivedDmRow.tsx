/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ErrorBoundary from "@components/ErrorBoundary";
import { copyWithToast } from "@utils/discord";
import { classes } from "@utils/misc";
import {
    ContextMenuApi,
    FluxDispatcher,
    IconUtils,
    Menu,
    React,
    showToast,
    useEffect,
    UserStore,
    useState,
} from "@webpack/common";

import { openArchivedDm, reopenDmOnDiscordServer } from "../engine/channelOpener";
import { refreshSingleEntryMetadata } from "../engine/metadataEnricher";
import { settings } from "../settings";
import { closeArchiveWorkspace, setEntryHidden, useOpeningChannelId } from "../store/archiveStore";
import type { ArchivedDmEntry, ArchiveViewMode, DiscoverySource } from "../types";
import { formatCompactDate, formatExactDate } from "../utils/snowflake";
import {
    DeletedUserIcon,
    GroupDmIcon,
    MoreHorizontalIcon,
    OpenChatIcon,
    RefreshIcon,
} from "./Icons";

export const STAGE_ROW_HEIGHT = 60;
export const SPLIT_ROW_HEIGHT = 54;

export interface ArchivedDmRowProps {
    entry: ArchivedDmEntry;
    viewMode: ArchiveViewMode;
    /** Rows sit under year headings, so their date can show the day instead of repeating the year */
    groupedByYear?: boolean;
    isCurrentChannel: boolean;
    isKeyboardFocused: boolean;
    onHoverFocus?: () => void;
    onOpenEntry?: (entry: ArchivedDmEntry) => void;
}

const SOURCE_LABELS: Record<DiscoverySource, string> = {
    store: "Local cache",
    read_state: "Read history",
    affinity: "Affinities",
    search: "Timeline scan",
    data_package: "Data Package",
    message_manager: "MessageManager",
    manual: "Manual ID",
};

function getRowAvatarUrl(entry: ArchivedDmEntry): string | null {
    if (entry.isDeletedAccount) return null;

    if (entry.isGroupDm) {
        if (entry.groupIcon) {
            return `https://cdn.discordapp.com/channel-icons/${entry.channelId}/${entry.groupIcon}.png?size=80`;
        }
        return null;
    }

    if (entry.recipientId) {
        const liveUser = UserStore.getUser?.(entry.recipientId);
        if (liveUser) {
            try {
                return IconUtils.getUserAvatarURL(liveUser, false, 80);
            } catch {
                // Fall back to cached avatar hash below
            }
        }
        if (entry.recipientAvatar) {
            return `https://cdn.discordapp.com/avatars/${entry.recipientId}/${entry.recipientAvatar}.png?size=80`;
        }
        try {
            return IconUtils.getDefaultAvatarURL(entry.recipientId);
        } catch {
            return null;
        }
    }

    return null;
}

function getInlineUsername(entry: ArchivedDmEntry): string | null {
    if (entry.isGroupDm || !entry.username) return null;
    const uname = entry.username.trim();
    if (!uname) return null;
    if (uname.toLowerCase() === entry.displayName.trim().toLowerCase()) return null;
    return entry.isDeletedAccount ? uname : `@${uname}`;
}

function getSecondaryLine(entry: ArchivedDmEntry, showSourceBadges: boolean): string {
    if (entry.inaccessible) {
        return "Inaccessible on Discord";
    }
    if (entry.lastMessageSnippet) {
        return entry.lastMessageSnippet;
    }
    if (entry.isGroupDm) {
        const parts: string[] = [];
        if (entry.groupMemberCount && entry.groupMemberCount > 0) {
            parts.push(`${entry.groupMemberCount} members`);
        } else if (!showSourceBadges) {
            parts.push("Group DM");
        }
        parts.push(SOURCE_LABELS[entry.discoverySource] ?? "Archive");
        return parts.join(" · ");
    }
    if (entry.isDeletedAccount) {
        const shortId = entry.recipientId
            ? `ID ${entry.recipientId}`
            : `Channel ${entry.channelId}`;
        const source = SOURCE_LABELS[entry.discoverySource];
        if (!showSourceBadges) {
            return source ? `Deleted account · ${source}` : `Deleted account · ${shortId}`;
        }
        return source ? `${source} · ${shortId}` : shortId;
    }
    const source = SOURCE_LABELS[entry.discoverySource];
    if (entry.username && entry.username.toLowerCase() === entry.displayName.toLowerCase()) {
        return source ? `@${entry.username} · ${source}` : `@${entry.username}`;
    }
    return source ? `Found via ${source}` : `Channel ${entry.channelId}`;
}

function triggerRefreshEntry(channelId: string): void {
    void refreshSingleEntryMetadata(channelId).then(
        updated => {
            if (updated) {
                showToast({ text: "Refreshed chat metadata", variant: "success" });
            } else {
                showToast({ text: "Could not refresh metadata", variant: "critical" });
            }
        },
        () => showToast({ text: "Failed to refresh metadata", variant: "critical" }),
    );
}

function ArchivedDmContextMenuBody({
    entry,
    onOpen,
}: {
    entry: ArchivedDmEntry;
    onOpen: () => void;
}) {
    const canReopen = !entry.isDeletedAccount && !entry.isGroupDm && Boolean(entry.recipientId);

    return (
        <Menu.Menu
            navId="vc-dmarchive-row-menu"
            onClose={() => FluxDispatcher.dispatch({ type: "CONTEXT_MENU_CLOSE" })}
            aria-label="Archived DM Actions"
        >
            <Menu.MenuItem id="vc-da-open" label="Open Chat" action={onOpen} />
            <Menu.MenuItem
                id="vc-da-refresh"
                label="Refresh Chat Metadata"
                action={() => triggerRefreshEntry(entry.channelId)}
            />
            {canReopen && (
                <Menu.MenuItem
                    id="vc-da-reopen"
                    label="Re-open in Discord Open DMs"
                    action={() => {
                        void reopenDmOnDiscordServer(entry);
                    }}
                />
            )}

            <Menu.MenuSeparator />

            <Menu.MenuItem
                id="vc-da-copy-channel"
                label="Copy Channel ID"
                action={() => {
                    void copyWithToast(entry.channelId, "Copied Channel ID");
                }}
            />
            {entry.recipientId && (
                <Menu.MenuItem
                    id="vc-da-copy-user"
                    label="Copy User ID"
                    action={() => {
                        void copyWithToast(entry.recipientId!, "Copied User ID");
                    }}
                />
            )}

            <Menu.MenuSeparator />

            <Menu.MenuItem
                id="vc-da-hide"
                label="Hide from Archive"
                color="danger"
                action={() => {
                    setEntryHidden(entry.channelId, true);
                    showToast({
                        text: "Hidden from archive (restore in Manage menu)",
                        variant: "default",
                    });
                }}
            />
        </Menu.Menu>
    );
}

function openRowContextMenu(e: React.MouseEvent, entry: ArchivedDmEntry, onOpen: () => void): void {
    e.preventDefault();
    e.stopPropagation();
    ContextMenuApi.openContextMenu(e, () => (
        <ErrorBoundary noop>
            <ArchivedDmContextMenuBody entry={entry} onOpen={onOpen} />
        </ErrorBoundary>
    ));
}

function ArchivedDmRowInner({
    entry,
    viewMode,
    groupedByYear,
    isCurrentChannel,
    isKeyboardFocused,
    onHoverFocus,
    onOpenEntry,
}: ArchivedDmRowProps) {
    const openingChannelId = useOpeningChannelId();
    const { showDateLabels, showSourceBadges, closeOnChatOpen } = settings.use([
        "showDateLabels",
        "showSourceBadges",
        "closeOnChatOpen",
    ]);
    const [imgFailed, setImgFailed] = useState(false);

    const avatarUrl = getRowAvatarUrl(entry);
    const isOpening = openingChannelId === entry.channelId;
    const isSplit = viewMode === "split";

    useEffect(() => {
        setImgFailed(false);
    }, [avatarUrl]);

    const compactDate = showDateLabels ? formatCompactDate(entry.lastActivityMs) : "";
    const dateLabel = groupedByYear && /^\d{4}$/.test(compactDate)
        ? new Date(entry.lastActivityMs).toLocaleDateString("en-US", { month: "short", day: "numeric" })
        : compactDate;
    const exactDate = formatExactDate(entry.lastActivityMs);
    const inlineUsername = getInlineUsername(entry);
    const secondaryLine = getSecondaryLine(entry, Boolean(showSourceBadges));

    // The split drawer is narrow and nearly every row is "Closed", so only the exceptions get a pill there
    const badgeLabel = showSourceBadges && !(isSplit && !entry.isDeletedAccount && !entry.isGroupDm)
        ? entry.isDeletedAccount
            ? "Deleted"
            : entry.isGroupDm
              ? "Group"
              : "Closed"
        : null;

    const badgeClass = entry.isDeletedAccount
        ? "vc-da-badge-deleted"
        : entry.isGroupDm
          ? "vc-da-badge-group"
          : "vc-da-badge-closed";

    const handleOpen = () => {
        if (onOpenEntry) {
            onOpenEntry(entry);
            return;
        }
        void openArchivedDm(entry).then(ok => {
            if (ok && viewMode === "stage" && closeOnChatOpen) {
                closeArchiveWorkspace();
            }
        });
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleOpen();
        }
    };

    const tooltipParts = [entry.displayName];
    if (entry.username) tooltipParts.push(`@${entry.username}`);
    if (exactDate) tooltipParts.push(`Last active: ${exactDate}`);

    return (
        <div
            role="option"
            tabIndex={-1}
            aria-selected={isCurrentChannel || isKeyboardFocused}
            className={classes(
                "vc-da-row",
                isSplit && "vc-da-row-split",
                isCurrentChannel && "vc-da-row-current",
                isKeyboardFocused && "vc-da-row-focused",
                entry.isDeletedAccount && "vc-da-row-deleted",
                entry.inaccessible && "vc-da-row-inaccessible",
            )}
            onClick={handleOpen}
            onMouseEnter={onHoverFocus}
            onKeyDown={handleKeyDown}
            onContextMenu={e => openRowContextMenu(e, entry, handleOpen)}
            title={tooltipParts.join(" · ")}
        >
            <div
                className={classes(
                    "vc-da-avatar-wrap",
                    isSplit && "vc-da-avatar-wrap-split",
                    entry.isDeletedAccount && "vc-da-avatar-deleted",
                    entry.isGroupDm && !avatarUrl && "vc-da-avatar-group",
                )}
            >
                {entry.isDeletedAccount ? (
                    <DeletedUserIcon width={isSplit ? 17 : 19} height={isSplit ? 17 : 19} />
                ) : avatarUrl && !imgFailed ? (
                    <img
                        src={avatarUrl}
                        alt=""
                        className="vc-da-avatar-img"
                        loading="lazy"
                        onError={() => setImgFailed(true)}
                    />
                ) : entry.isGroupDm ? (
                    <GroupDmIcon width={isSplit ? 17 : 19} height={isSplit ? 17 : 19} />
                ) : (
                    <span className="vc-da-avatar-initial" aria-hidden="true">
                        {entry.displayName.charAt(0).toUpperCase() || "?"}
                    </span>
                )}
            </div>

            <div className="vc-da-row-body">
                <div className="vc-da-row-line1">
                    <span className="vc-da-row-name" dir="auto">{entry.displayName}</span>
                    {!isSplit && inlineUsername && (
                        <span className="vc-da-row-handle" dir="auto">{inlineUsername}</span>
                    )}
                    {badgeLabel && (
                        <span className={classes("vc-da-badge", badgeClass)}>{badgeLabel}</span>
                    )}
                </div>
                <div className="vc-da-row-line2">
                    <span
                        dir="auto"
                        className={classes(
                            "vc-da-row-subtext",
                            entry.lastMessageSnippet && "vc-da-row-snippet",
                        )}
                    >
                        {secondaryLine}
                    </span>
                </div>
            </div>

            <div className="vc-da-row-right">
                {isOpening ? (
                    <span className="vc-da-spinner" aria-label="Opening chat" />
                ) : (
                    <>
                        {dateLabel && (
                            <span
                                className="vc-da-row-date"
                                title={exactDate ? `Last active: ${exactDate}` : undefined}
                            >
                                {dateLabel}
                            </span>
                        )}
                        <div className="vc-da-row-actions">
                            <button
                                type="button"
                                className="vc-da-action-circle"
                                title="Open chat"
                                aria-label={`Open chat with ${entry.displayName}`}
                                onClick={e => {
                                    e.stopPropagation();
                                    handleOpen();
                                }}
                            >
                                <OpenChatIcon width={16} height={16} />
                            </button>
                            {!isSplit && (
                                <button
                                    type="button"
                                    className="vc-da-action-circle"
                                    title="Refresh chat details"
                                    aria-label={`Refresh metadata for ${entry.displayName}`}
                                    onClick={e => {
                                        e.stopPropagation();
                                        triggerRefreshEntry(entry.channelId);
                                    }}
                                >
                                    <RefreshIcon width={16} height={16} />
                                </button>
                            )}
                            <button
                                type="button"
                                className="vc-da-action-circle"
                                title="More actions"
                                aria-label={`More actions for ${entry.displayName}`}
                                onClick={e => openRowContextMenu(e, entry, handleOpen)}
                            >
                                <MoreHorizontalIcon width={16} height={16} />
                            </button>
                        </div>
                    </>
                )}
            </div>
        </div>
    );
}

export function ArchivedDmRow(props: ArchivedDmRowProps) {
    return (
        <ErrorBoundary noop>
            <ArchivedDmRowInner {...props} />
        </ErrorBoundary>
    );
}
