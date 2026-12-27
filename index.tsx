/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import { ApplicationCommandInputType } from "@api/Commands";
import { isPluginEnabled } from "@api/PluginManager";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { useForceUpdater } from "@utils/react";
import definePlugin, { StartAt } from "@utils/types";
import {
    PrivateChannelSortStore,
    React,
    useEffect,
    useMemo,
    UserStore,
    useStateFromStores,
} from "@webpack/common";

import {
    ArchiveSidebarNavButton,
    ArchiveTitlebarButton,
    isPrimaryNavMounted,
    markPrimaryNavRendered,
    resetPrimaryNavRendered,
} from "./components/ArchiveNavButton";
import { mountArchiveWorkspace, unmountArchiveWorkspace } from "./components/ArchiveWorkspace";
import { cancelDiscoveryScan, seedFromLocalCaches } from "./engine/discoveryEngine";
import { cancelMetadataEnrichment } from "./engine/metadataEnricher";
import { settings } from "./settings";
import {
    closeArchiveWorkspace,
    disposeArchiveStore,
    getArchiveCounts,
    getArchiveSnapshot,
    getOpenDmChannelIdSet,
    initArchiveStore,
    mergeDiscoveredEntries,
    openArchiveWorkspace,
    registerSidebarUpdater,
    toggleArchiveWorkspace,
    useArchiveSnapshot,
} from "./store/archiveStore";
import { ARCHIVE_NAV_ID } from "./types";
import { extractRawChannelMetadata, truncateSnippet } from "./utils/deletedUser";
import { isValidSnowflake, snowflakeToTimestamp } from "./utils/snowflake";

const FALLBACK_NAV_ROW_HEIGHT = 44;

interface PinDMsLike {
    isCategoryIndex?: (section: number) => boolean | null | undefined;
    isChannelIndex?: (section: number, row: number) => boolean | null | undefined;
    isChannelHidden?: (section: number, row: number) => boolean | null | undefined;
}

interface PrivateChannelsListInstance {
    props?: {
        privateChannelIds?: string[];
    };
}

let pluginActive = false;
let keydownHandler: ((ev: KeyboardEvent) => void) | null = null;

function getActivePinDms(): PinDMsLike | null {
    if (!isPluginEnabled("PinDMs")) return null;
    const { plugins } = Vencord.Plugins as { plugins: Record<string, unknown> };
    return (plugins.PinDMs as PinDMsLike | undefined) ?? null;
}

function shouldDeferToPinDms(section: number, row?: number): boolean {
    const pinDms = getActivePinDms();
    if (!pinDms) return false;
    if (pinDms.isCategoryIndex?.(section)) return true;
    if (row !== undefined) {
        if (pinDms.isChannelIndex?.(section, row)) return true;
        if (pinDms.isChannelHidden?.(section, row)) return true;
    }
    return false;
}

async function initForUser(userId: string): Promise<void> {
    await initArchiveStore(userId);
    if (!pluginActive) return;
    if (settings.store.autoSeedFromLocalStores) {
        await seedFromLocalCaches();
    }
}

function maybeAutoCloseStageOnNavigate(): void {
    const snap = getArchiveSnapshot();
    if (!snap.ui.workspaceOpen) return;
    if (snap.ui.viewMode !== "stage") return;
    if (!settings.store.closeOnChatOpen) return;
    closeArchiveWorkspace();
}

function SettingsAboutContent() {
    const snap = useArchiveSnapshot();
    const openDmIds = useStateFromStores(
        [PrivateChannelSortStore],
        () => PrivateChannelSortStore?.getPrivateChannelIds?.() ?? [],
    );
    const { keepClickedInPlace } = settings.use(["keepClickedInPlace"]);
    const counts = useMemo(
        () => getArchiveCounts(getOpenDmChannelIdSet(), Boolean(keepClickedInPlace)),
        [snap.entriesVersion, snap.sessionOpenedIds, openDmIds, keepClickedInPlace],
    );

    return (
        <div className="vc-da-about">
            <div className="vc-da-about-stats">
                Archived DMs: <strong>{counts.all.toLocaleString()}</strong> (
                {counts.closed.toLocaleString()} closed, {counts.deleted.toLocaleString()} deleted
                accounts, {counts.groups.toLocaleString()} groups
                {counts.hidden > 0 ? `, ${counts.hidden.toLocaleString()} hidden` : ""})
            </div>
            <div className="vc-da-about-actions">
                <Button variant="primary" size="small" onClick={() => openArchiveWorkspace()}>
                    Open DM Archive
                </Button>
                <Button
                    variant="secondary"
                    size="small"
                    onClick={() => openArchiveWorkspace({ openManage: true })}
                >
                    Scan &amp; Manage
                </Button>
            </div>
        </div>
    );
}

function SettingsAbout() {
    return (
        <ErrorBoundary noop>
            <SettingsAboutContent />
        </ErrorBoundary>
    );
}

export default definePlugin({
    name: "DMArchive",
    description:
        "Discovers closed DMs, old chats, Group DMs, and deleted-account conversations and makes them browsable in a native full-stage or split-view DM Archive workspace.",
    tags: ["Friends", "Organisation"],
    authors: [{ name: "Omar Ayman Ali", id: 0n }],
    settings,
    startAt: StartAt.WebpackReady,
    settingsAboutComponent: SettingsAbout,

    patches: [
        {
            // Primary entry point: native nav button directly under Friends at the top of the DM sidebar
            find: '.FRIENDS},"friends"',
            replacement: [
                {
                    match: /let\{showLibrary:\i,/,
                    replace: "$self.useArchivedDms();$&",
                },
                {
                    match: /\.FRIENDS\},"friends"\)(?=,)/,
                    replace: "$&,$self.renderSidebarNavItem()",
                },
            ],
        },
        {
            // Global 1-click toggle icon in Discord's top titlebar (compatible with VencordToolbox)
            find: '?"BACK_FORWARD_NAVIGATION":',
            replacement: {
                match: /trailing:.{0,150}?\{children:\[/,
                replace: "$&$self.renderTitlebarButton(),",
            },
        },
        {
            // Automatic fallback: if the Friends nav slot does not mount, prepend a single nav row at index 0
            find: '"dm-quick-launcher"===',
            replacement: [
                {
                    match: /(?<=channels:\i,)privateChannelIds:([^,]+)(?=,listRef:)/,
                    replace: "privateChannelIds:$self.augmentPrivateChannelIds($1)",
                },
                {
                    match: /renderRow(?:",|=)(\i)=>{/,
                    replace:
                        "$&{const _vcDa=$self.renderFallbackNavRow(this,$1);if(_vcDa!==undefined)return _vcDa;}",
                },
                {
                    match: /getRowHeight(?:",|=)\((\i),(\i)\)=>{/,
                    replace:
                        "$&{const _vcDaH=$self.getFallbackNavRowHeight(this,$1,$2);if(_vcDaH!==undefined)return _vcDaH;}",
                },
            ],
        },
    ],

    commands: [
        {
            name: "dmarchive",
            description: "Open the DM Archive workspace",
            inputType: ApplicationCommandInputType.BUILT_IN,
            execute() {
                openArchiveWorkspace();
            },
        },
    ],

    flux: {
        CONNECTION_OPEN() {
            const userId = UserStore.getCurrentUser()?.id;
            if (!userId) return;
            void initForUser(userId);
        },

        CHANNEL_SELECT() {
            maybeAutoCloseStageOnNavigate();
        },

        GUILD_SELECT() {
            maybeAutoCloseStageOnNavigate();
        },

        CHANNEL_DELETE(data: { channel?: any }) {
            const channel = data?.channel;
            if (!channel || channel.guild_id) return;
            const channelType = Number(channel.type);
            if (channelType !== 1 && channelType !== 3) return;
            const currentUserId = UserStore.getCurrentUser()?.id;
            const meta = extractRawChannelMetadata(channel, currentUserId);
            if (!meta) return;
            mergeDiscoveredEntries(
                [
                    {
                        ...meta,
                        discoverySource: "store",
                    },
                ],
                { immediate: true },
            );
        },

        MESSAGE_CREATE(data: { message?: any; channelId?: string }) {
            const msg = data?.message;
            const channelId =
                typeof msg?.channel_id === "string"
                    ? msg.channel_id
                    : typeof data?.channelId === "string"
                      ? data.channelId
                      : "";
            if (!channelId) return;
            const existing = getArchiveSnapshot().byId.get(channelId);
            if (!existing) return;

            const messageId =
                typeof msg?.id === "string" && isValidSnowflake(msg.id) ? msg.id : undefined;
            const rawTs = msg?.timestamp ? Date.parse(String(msg.timestamp)) : NaN;
            const activityMs = messageId
                ? snowflakeToTimestamp(messageId)
                : Number.isFinite(rawTs) && rawTs > 0
                  ? rawTs
                  : 0;
            const snippet = truncateSnippet(msg?.content);
            if (!messageId && activityMs <= 0 && !snippet) return;

            mergeDiscoveredEntries([
                {
                    channelId,
                    ...(messageId ? { lastMessageId: messageId } : {}),
                    ...(activityMs > 0 ? { lastActivityMs: activityMs } : {}),
                    ...(snippet ? { lastMessageSnippet: snippet } : {}),
                },
            ]);
        },
    },

    start() {
        pluginActive = true;
        mountArchiveWorkspace();

        keydownHandler = (ev: KeyboardEvent) => {
            try {
                if (!settings.store.enableShortcut) return;
                if (
                    (ev.ctrlKey || ev.metaKey) &&
                    ev.shiftKey &&
                    !ev.altKey &&
                    ev.key.toLowerCase() === "a"
                ) {
                    const target = ev.target as HTMLElement | null;
                    if (
                        target &&
                        (target.tagName === "INPUT" ||
                            target.tagName === "TEXTAREA" ||
                            target.isContentEditable)
                    ) {
                        return;
                    }
                    ev.preventDefault();
                    ev.stopPropagation();
                    toggleArchiveWorkspace();
                }
            } catch {
                // Keep Discord keyboard handling safe
            }
        };
        window.addEventListener("keydown", keydownHandler, true);

        const userId = UserStore.getCurrentUser()?.id;
        if (!userId) return;
        void initForUser(userId);
    },

    stop() {
        pluginActive = false;
        if (keydownHandler) {
            window.removeEventListener("keydown", keydownHandler, true);
            keydownHandler = null;
        }
        cancelDiscoveryScan();
        cancelMetadataEnrichment();
        resetPrimaryNavRendered();
        unmountArchiveWorkspace();
        disposeArchiveStore();
    },

    useArchivedDms() {
        try {
            const forceUpdate = useForceUpdater();
            useEffect(() => registerSidebarUpdater(forceUpdate), [forceUpdate]);
            settings.use(["showSidebarNavButton", "keepClickedInPlace"]);
        } catch {
            // Keep sidebar render safe on hook errors
        }
    },

    renderSidebarNavItem(): React.ReactElement | null {
        try {
            markPrimaryNavRendered();
            if (!settings.store.showSidebarNavButton) return null;
            return <ArchiveSidebarNavButton key="vc-dm-archive-nav" />;
        } catch {
            return null;
        }
    },

    renderTitlebarButton(): React.ReactElement | null {
        try {
            return (
                <ErrorBoundary key="vc-dm-archive-titlebar" noop>
                    <ArchiveTitlebarButton />
                </ErrorBoundary>
            );
        } catch {
            return null;
        }
    },

    augmentPrivateChannelIds(openIds: string[]): string[] {
        try {
            if (!Array.isArray(openIds)) return openIds;
            if (!settings.store.showSidebarNavButton) return openIds;
            if (isPrimaryNavMounted()) return openIds;
            if (openIds[0] === ARCHIVE_NAV_ID) return openIds;
            return [ARCHIVE_NAV_ID, ...openIds];
        } catch {
            return openIds;
        }
    },

    renderFallbackNavRow(
        instance: PrivateChannelsListInstance | undefined,
        args: { section: number; row: number } | undefined,
    ): React.ReactElement | null | undefined {
        try {
            if (!args || args.section === 0) return undefined;
            if (shouldDeferToPinDms(args.section, args.row)) return undefined;

            const id = instance?.props?.privateChannelIds?.[args.row];
            if (id !== ARCHIVE_NAV_ID) return undefined;

            return (
                <ErrorBoundary noop key={ARCHIVE_NAV_ID}>
                    <ArchiveSidebarNavButton isFallback />
                </ErrorBoundary>
            );
        } catch {
            return undefined;
        }
    },

    getFallbackNavRowHeight(
        instance: PrivateChannelsListInstance | undefined,
        section: number,
        row: number,
    ): number | undefined {
        try {
            if (section === 0) return undefined;
            if (shouldDeferToPinDms(section, row)) return undefined;

            const id = instance?.props?.privateChannelIds?.[row];
            if (id !== ARCHIVE_NAV_ID) return undefined;

            return FALLBACK_NAV_ROW_HEIGHT;
        } catch {
            return undefined;
        }
    },
});
