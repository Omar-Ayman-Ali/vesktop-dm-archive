/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { classes } from "@utils/misc";
import type { IconComponent } from "@utils/types";
import { React } from "@webpack/common";

export const ArchiveIcon: IconComponent = ({ height = 18, width = 18, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <rect x="2" y="4" width="20" height="5" rx="1.5" />
        <path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9" />
        <path d="M10 13h4" />
    </svg>
);

export const DeletedUserIcon: IconComponent = ({ height = 18, width = 18, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <circle cx="9.5" cy="7.5" r="3.5" />
        <path d="M3 19.5c0-3.1 2.9-5.5 6.5-5.5 1.1 0 2.1.2 3 .6" />
        <path d="M16 14l5 5" />
        <path d="M21 14l-5 5" />
    </svg>
);

export const GroupDmIcon: IconComponent = ({ height = 18, width = 18, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <circle cx="9" cy="8" r="3.2" />
        <path d="M2.5 19c0-3 2.9-5.2 6.5-5.2s6.5 2.2 6.5 5.2" />
        <path d="M15.8 5.2a3 3 0 0 1 0 5.6" />
        <path d="M17.8 14.1c2.2.7 3.7 2.5 3.7 4.9" />
    </svg>
);

export const SearchIcon: IconComponent = ({ height = 16, width = 16, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <circle cx="11" cy="11" r="7" />
        <path d="M20 20l-4.2-4.2" />
    </svg>
);

export const ScanIcon: IconComponent = ({ height = 16, width = 16, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <path d="M3 7V5a2 2 0 0 1 2-2h2" />
        <path d="M17 3h2a2 2 0 0 1 2 2v2" />
        <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
        <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
        <circle cx="12" cy="12" r="3" />
        <path d="M12 7v2" />
        <path d="M12 15v2" />
    </svg>
);

export const RefreshIcon: IconComponent = ({ height = 15, width = 15, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <path d="M21 12a9 9 0 1 1-2.64-6.36" />
        <path d="M21 3v6h-6" />
    </svg>
);

export const SplitViewIcon: IconComponent = ({ height = 16, width = 16, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M9.5 4v16" />
    </svg>
);

export const ExpandViewIcon: IconComponent = ({ height = 16, width = 16, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <path d="M15 3h6v6" />
        <path d="M9 21H3v-6" />
        <path d="M21 3l-7 7" />
        <path d="M3 21l7-7" />
    </svg>
);

export const MoreHorizontalIcon: IconComponent = ({ height = 16, width = 16, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="currentColor"
        aria-hidden="true"
    >
        <circle cx="5" cy="12" r="2" />
        <circle cx="12" cy="12" r="2" />
        <circle cx="19" cy="12" r="2" />
    </svg>
);

export const OpenChatIcon: IconComponent = ({ height = 15, width = 15, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
    </svg>
);

export const CloseIcon: IconComponent = ({ height = 16, width = 16, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <path d="M18 6L6 18" />
        <path d="M6 6l12 12" />
    </svg>
);

export const PauseIcon: IconComponent = ({ height = 14, width = 14, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="currentColor"
        aria-hidden="true"
    >
        <rect x="6" y="4" width="4" height="16" rx="1" />
        <rect x="14" y="4" width="4" height="16" rx="1" />
    </svg>
);

export const PlayIcon: IconComponent = ({ height = 14, width = 14, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="currentColor"
        aria-hidden="true"
    >
        <path d="M6 4.75a1 1 0 0 1 1.52-.85l11.5 7.25a1 1 0 0 1 0 1.7l-11.5 7.25A1 1 0 0 1 6 19.25V4.75z" />
    </svg>
);

export const StopIcon: IconComponent = ({ height = 14, width = 14, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="currentColor"
        aria-hidden="true"
    >
        <rect x="5" y="5" width="14" height="14" rx="2" />
    </svg>
);

export const UploadIcon: IconComponent = ({ height = 15, width = 15, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
        <polyline points="17 8 12 3 7 8" />
        <line x1="12" y1="3" x2="12" y2="15" />
    </svg>
);

export const SlidersIcon: IconComponent = ({ height = 15, width = 15, className }) => (
    <svg
        viewBox="0 0 24 24"
        height={height}
        width={width}
        className={classes("vc-da-icon", className)}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <line x1="4" y1="21" x2="4" y2="14" />
        <line x1="4" y1="10" x2="4" y2="3" />
        <line x1="12" y1="21" x2="12" y2="12" />
        <line x1="12" y1="8" x2="12" y2="3" />
        <line x1="20" y1="21" x2="20" y2="16" />
        <line x1="20" y1="12" x2="20" y2="3" />
        <line x1="1" y1="14" x2="7" y2="14" />
        <line x1="9" y1="8" x2="15" y2="8" />
        <line x1="17" y1="16" x2="23" y2="16" />
    </svg>
);
