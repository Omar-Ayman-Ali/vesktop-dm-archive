/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { ConfirmModal } from "@components/ConfirmModal";
import ErrorBoundary from "@components/ErrorBoundary";
import { classes } from "@utils/misc";
import { chooseFile } from "@utils/web";
import { openModal, React, showToast, useState } from "@webpack/common";

import { importDataPackageFile } from "../engine/dataPackage";
import {
    cancelDiscoveryScan,
    isDiscoveryScanActive,
    resolveManualIds,
    seedFromLocalCaches,
    startDiscoveryScan,
} from "../engine/discoveryEngine";
import {
    cancelMetadataEnrichment,
    isMetadataEnrichmentActive,
    startMetadataEnrichment,
} from "../engine/metadataEnricher";
import {
    flushArchivePersistence,
    getArchiveSnapshot,
    resetArchiveStore,
    unhideAllEntries,
    useArchiveSnapshot,
    useScanState,
} from "../store/archiveStore";
import type { ArchiveCounts, DiscoveryDepth } from "../types";
import { CloseIcon, RefreshIcon, ScanIcon, UploadIcon } from "./Icons";

export interface ArchiveManagePopoverProps {
    counts: ArchiveCounts;
    depth: DiscoveryDepth;
    incremental: boolean;
    onDepthChange: (depth: DiscoveryDepth) => void;
    onIncrementalChange: (incremental: boolean) => void;
    onClose: () => void;
}

const DEPTH_OPTIONS: readonly { id: DiscoveryDepth; label: string; hint: string }[] = [
    { id: "fast", label: "Fast", hint: "~10–25s" },
    { id: "deep", label: "Deep", hint: "~45–110s" },
    { id: "exhaustive", label: "Exhaustive", hint: "Full sweep" },
];

function formatRelativeAge(tsMs: number): string {
    if (!Number.isFinite(tsMs) || tsMs <= 0) return "Never scanned";
    const diffMs = Math.max(0, Date.now() - tsMs);
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return "Scanned just now";
    if (mins < 60) return `Last scanned ${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `Last scanned ${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `Last scanned ${days}d ago`;
}

function ArchiveManagePopoverInner({
    counts,
    depth,
    incremental,
    onDepthChange,
    onIncrementalChange,
    onClose,
}: ArchiveManagePopoverProps) {
    const snap = useArchiveSnapshot();
    const { scan, enrich } = useScanState();

    const [importing, setImporting] = useState(false);
    const [showManual, setShowManual] = useState(false);
    const [manualInput, setManualInput] = useState("");
    const [resolvingManual, setResolvingManual] = useState(false);
    const [seeding, setSeeding] = useState(false);

    const scanActive =
        scan.phase === "running" ||
        scan.phase === "rate_limited" ||
        scan.phase === "paused" ||
        isDiscoveryScanActive();
    const isEnriching = enrich.running || isMetadataEnrichmentActive();
    const lastScanAge = formatRelativeAge(snap.scanMeta?.lastScanAtMs ?? 0);

    const handleStartScan = () => {
        void startDiscoveryScan({ depth, incremental });
        onClose();
    };

    const handleImportDataPackage = async () => {
        const file = await chooseFile(".zip,application/zip,.json,application/json");
        if (!file) return;

        setImporting(true);
        try {
            const existingIds = new Set(getArchiveSnapshot().byId.keys());
            const result = await importDataPackageFile(file);
            if (!result.entries.length) {
                showToast({
                    text: "No DM channels found in the selected file.",
                    variant: "default",
                });
                return;
            }
            let added = 0;
            for (const entry of result.entries) {
                if (!existingIds.has(entry.channelId)) {
                    added += 1;
                }
            }
            showToast({
                text: `Imported ${result.totalFound.toLocaleString()} DMs (${added.toLocaleString()} new).`,
                variant: "success",
            });
        } catch (err: any) {
            showToast({
                text: err?.message || "Failed to parse Discord Data Package file.",
                variant: "critical",
            });
        } finally {
            setImporting(false);
        }
    };

    const handleResolveManual = async () => {
        if (!manualInput.trim()) {
            showToast({
                text: "Paste one or more Channel IDs, User IDs, or mentions.",
                variant: "critical",
            });
            return;
        }
        setResolvingManual(true);
        try {
            const { added, resolved, failed, errors } = await resolveManualIds(manualInput);
            await flushArchivePersistence();
            const summary = `Resolved ${resolved} ID${resolved === 1 ? "" : "s"} (${added} new${failed > 0 ? `, ${failed} failed` : ""}).`;
            showToast({
                text: errors.length > 0 && resolved === 0 ? errors[0] : summary,
                variant: errors.length > 0 && resolved === 0 ? "critical" : "success",
            });
            if (resolved > 0) {
                setManualInput("");
            }
        } catch (err: any) {
            showToast({
                text: err?.message || "Failed to resolve manual IDs.",
                variant: "critical",
            });
        } finally {
            setResolvingManual(false);
        }
    };

    const handleSeedLocal = async () => {
        setSeeding(true);
        try {
            const count = await seedFromLocalCaches();
            await flushArchivePersistence();
            showToast({
                text: `Re-seeded local caches (${count.toLocaleString()} new).`,
                variant: "success",
            });
        } catch (err: any) {
            showToast({
                text: err?.message || "Failed to re-seed local caches.",
                variant: "critical",
            });
        } finally {
            setSeeding(false);
        }
    };

    const handleUnhideAll = () => {
        const restored = unhideAllEntries();
        showToast({
            text:
                restored > 0
                    ? `Restored ${restored.toLocaleString()} hidden DM${restored === 1 ? "" : "s"}.`
                    : "No hidden DMs to restore.",
            variant: "success",
        });
    };

    const handleReset = () => {
        openModal(confirmProps => (
            <ConfirmModal
                {...confirmProps}
                title="Reset DM Archive?"
                subtitle="This clears all cached archived DMs and scan history from IndexedDB on this device. Your actual Discord messages and open DMs are never touched."
                confirmText="Reset Archive"
                variant="critical"
                onConfirm={async () => {
                    cancelDiscoveryScan();
                    cancelMetadataEnrichment();
                    await resetArchiveStore();
                    showToast({ text: "DM archive cleared.", variant: "success" });
                    onClose();
                }}
            />
        ));
    };

    return (
        <div className="vc-da-manage-popover" role="dialog" aria-label="Manage DM Archive">
            <div className="vc-da-manage-header">
                <div className="vc-da-manage-title-group">
                    <span className="vc-da-manage-title">Scan &amp; Manage Archive</span>
                    <span className="vc-da-manage-sub">{lastScanAge}</span>
                </div>
                <button
                    type="button"
                    className="vc-da-icon-btn"
                    onClick={onClose}
                    title="Close panel"
                    aria-label="Close manage panel"
                >
                    <CloseIcon width={15} height={15} />
                </button>
            </div>

            <div className="vc-da-manage-section">
                <div className="vc-da-manage-label">Discovery Depth</div>
                <div className="vc-da-depth-grid" role="radiogroup" aria-label="Scan depth">
                    {DEPTH_OPTIONS.map(opt => (
                        <button
                            key={opt.id}
                            type="button"
                            role="radio"
                            aria-checked={depth === opt.id}
                            disabled={scanActive}
                            className={classes(
                                "vc-da-depth-option",
                                depth === opt.id && "vc-da-depth-option-active",
                            )}
                            onClick={() => onDepthChange(opt.id)}
                        >
                            <span className="vc-da-depth-name">{opt.label}</span>
                            <span className="vc-da-depth-hint">{opt.hint}</span>
                        </button>
                    ))}
                </div>

                <div className="vc-da-mode-toggle-row" role="radiogroup" aria-label="Scan mode">
                    <button
                        type="button"
                        role="radio"
                        aria-checked={incremental}
                        disabled={scanActive}
                        className={classes(
                            "vc-da-mode-pill",
                            incremental && "vc-da-mode-pill-active",
                        )}
                        onClick={() => onIncrementalChange(true)}
                    >
                        Incremental (Fast)
                    </button>
                    <button
                        type="button"
                        role="radio"
                        aria-checked={!incremental}
                        disabled={scanActive}
                        className={classes(
                            "vc-da-mode-pill",
                            !incremental && "vc-da-mode-pill-active",
                        )}
                        onClick={() => onIncrementalChange(false)}
                    >
                        Full Rescan
                    </button>
                </div>

                <Button
                    variant="primary"
                    size="small"
                    disabled={scanActive}
                    onClick={handleStartScan}
                >
                    <span className="vc-da-btn-inline">
                        <ScanIcon width={14} height={14} />
                        <span>{incremental ? "Run Incremental Scan" : "Run Full Rescan"}</span>
                    </span>
                </Button>
            </div>

            <div className="vc-da-manage-divider" />

            <div className="vc-da-manage-section">
                <div className="vc-da-manage-label">Metadata &amp; Import</div>
                <div className="vc-da-manage-actions">
                    {!isEnriching ? (
                        <Button
                            variant="secondary"
                            size="small"
                            disabled={counts.unenriched === 0}
                            onClick={() => {
                                void startMetadataEnrichment();
                                onClose();
                            }}
                        >
                            <span className="vc-da-btn-inline">
                                <RefreshIcon width={14} height={14} />
                                <span>
                                    Enrich Missing Names ({counts.unenriched.toLocaleString()})
                                </span>
                            </span>
                        </Button>
                    ) : (
                        <Button
                            variant="dangerPrimary"
                            size="small"
                            onClick={cancelMetadataEnrichment}
                        >
                            Cancel Enrichment
                        </Button>
                    )}

                    <Button
                        variant="secondary"
                        size="small"
                        disabled={importing}
                        onClick={() => void handleImportDataPackage()}
                    >
                        <span className="vc-da-btn-inline">
                            <UploadIcon width={14} height={14} />
                            <span>
                                {importing ? "Importing..." : "Import Data Package (.zip / .json)"}
                            </span>
                        </span>
                    </Button>

                    <Button
                        variant="secondary"
                        size="small"
                        onClick={() => setShowManual(v => !v)}
                    >
                        {showManual ? "Hide Manual ID Input" : "Add by Channel / User ID"}
                    </Button>
                </div>

                {showManual && (
                    <div className="vc-da-manual-box">
                        <textarea
                            className="vc-da-textarea"
                            value={manualInput}
                            disabled={resolvingManual}
                            onChange={e => setManualInput(e.target.value)}
                            placeholder="Paste Channel IDs, User IDs, <@mentions>, or <#channel> tags..."
                            aria-label="Manual Channel or User IDs"
                        />
                        <Button
                            variant="primary"
                            size="small"
                            disabled={resolvingManual || !manualInput.trim()}
                            onClick={() => void handleResolveManual()}
                        >
                            {resolvingManual ? "Resolving..." : "Resolve IDs"}
                        </Button>
                    </div>
                )}
            </div>

            <div className="vc-da-manage-divider" />

            <div className="vc-da-manage-footer">
                <div className="vc-da-manage-footer-left">
                    <Button
                        variant="secondary"
                        size="xs"
                        disabled={seeding}
                        onClick={() => void handleSeedLocal()}
                    >
                        {seeding ? "Seeding..." : "Re-seed Cache"}
                    </Button>
                    <Button
                        variant="secondary"
                        size="xs"
                        disabled={counts.hidden === 0}
                        onClick={handleUnhideAll}
                    >
                        Unhide{counts.hidden > 0 ? ` (${counts.hidden})` : ""}
                    </Button>
                </div>
                <Button variant="dangerSecondary" size="xs" onClick={handleReset}>
                    Reset
                </Button>
            </div>
        </div>
    );
}

export function ArchiveManagePopover(props: ArchiveManagePopoverProps) {
    return (
        <ErrorBoundary>
            <ArchiveManagePopoverInner {...props} />
        </ErrorBoundary>
    );
}
