# DMArchive

A standalone Vencord / Vesktop userplugin that discovers **closed DMs, old chats, Group DMs, and deleted-account conversations** and gives you a fast, Discord-native **DM Archive** workspace to scroll through all of them effortlessly.

## Placement & Workspace

- **Top of DM Sidebar (under Friends)** — Adds a native **DM Archive** navigation item right beneath **Friends** with a live archived count badge and active scan indicator (no scrolling past open DMs to reach it). Includes an automatic top-of-DM-list fallback and zero conflict with `PinDMs`.
- **Global Titlebar Button & Shortcut** — Quick-toggle icon in Discord's top titlebar plus `Ctrl+Shift+A` (and `/dmarchive`) so you can jump into or return to your exact scroll position from anywhere in Discord.
- **Full-Stage Native View** — Opens flush over Discord's main content pane (matching Discord's native **Friends** and **Message Requests** pages) with modern Visual Refresh tokens, Year dividers, 60fps virtualized scrolling, message preview snippets, hover quick-actions, and full keyboard navigation (`↑`/`↓`, `Enter`, `/`, `Esc`).
- **Split / Side-by-Side View (`◫`)** — Toggle Split View to dock DM Archive beside the live chat pane so you can click down row-by-row through dozens of old or `Deleted User` chats without losing your scroll spot.
- **Unified Live Discovery** — Scan progress, Pause/Resume/Stop controls, depth presets, metadata enrichment, Discord Data Package import (`.zip` / `index.json`), and manual ID resolution are built right into the workspace header and Manage popover—watching discovered DMs stream in live as you scroll.

## Fast Read-Only Discovery

- **Instant 0ms Local Seeding** — Harvests Discord's local disk cache, `ChannelStore`, `ReadStateStore`, `UserGuildSettingsStore`, `UserSettingsProtoStore`, `MessageRequestStore`, `RelationshipStore`, `UserAffinitiesStore`, `DraftStore`, and optional local caches with zero API calls.
- **Adaptive 5-Tab Incremental Timeline Scan** — Runs a read-only multi-facet `POST /users/@me/messages/search/tabs` sweep first, remembers covered time ranges and negative IDs in IndexedDB so repeat scans finish in seconds, and uses strict ReadState/Affinity mop-up while honoring Discord rate limits (hard `>= 500ms` floor) and halting immediately on CAPTCHA/auth blocks.
- **Zero-Mutation Opening** — Clicking any archived or deleted-account DM calls read-only `GET /channels/{id}`, hydrates the channel locally for the session, and loads history without calling `POST /users/@me/channels` or evicting open DMs. Right-click a non-deleted 1-on-1 DM and pick **Re-open in Discord Open DMs** to explicitly promote it back.

## Usage

1. Build Vencord from `/home/arslan/Documents/Vencord`:
   ```bash
   pnpm build --dev
   ```
2. Restart or reload Vesktop and enable **DMArchive** in **Settings → Vencord → Plugins**.
3. Click **DM Archive** under **Friends** (or the top titlebar icon, or press `Ctrl+Shift+A`).

## Settings

- **Show Sidebar Nav Button** (`true`) — Show the DM Archive button under Friends in the DM sidebar.
- **Show Titlebar Button** (`true`) — Show the quick-toggle icon in the top titlebar.
- **Default View Mode** (`stage`) — Open in **Full Stage** or **Split View** by default.
- **Close On Chat Open** (`true`) — Automatically close Full Stage mode after clicking a chat (Split View stays docked).
- **Enable Shortcut** (`true`) — Toggle DM Archive with `Ctrl+Shift+A`.
- **Auto-seed from Local Stores** (`true`) — Seed local Discord caches on startup with no network calls.
- **Keep Clicked in Place** (`true`) — Keep session-opened archived DMs inside the archive list while browsing.
- **Show Date Labels** (`true`) — Show compact date labels with full timestamp tooltips.
- **Show Source Badges** (`true`) — Show `Deleted` / `Group` / `Closed` pills on archived rows.
- **Default Scan Depth** (`fast`) — `fast`, `deep`, or `exhaustive`.
- **Search Delay (ms)** (`600`) — Minimum start-to-start delay between timeline search requests (clamped `>= 500ms`).
- **Max Cached DMs** (`10000`) — Maximum archived DMs persisted in IndexedDB.
