# DMArchive

**Find the DMs you closed, even with deleted accounts, and read them without reopening them.**

![A scan fills the DM Archive list, the list is filtered to deleted accounts and searched, and an old chat opens](demo.gif)

<sub>The real interface with made-up chats and a simulated scan. Real scans take longer.</sub>

Closing a DM on Discord hides it, and there is no list of the ones you closed. DMArchive is a [Vencord](https://github.com/Vendicated/Vencord) / [Vesktop](https://github.com/Vencord/Vesktop) userplugin that finds those chats and lists them on a **DM Archive** page under **Friends**.

> [!WARNING]
> **Use this at your own risk.** Scans send automated requests from your account, which can break Discord's Terms of Service and may get it limited or banned. Scans are paced and stop if Discord asks for a CAPTCHA, but that does not remove the risk.

[Features](#features) · [Install](#install) · [Use it](#use-it) · [Settings](#settings) · [How it works](#how-it-works)

## Features

- **Find old chats:** closed DMs, group DMs and conversations with deleted accounts, all in one list.
- **Search and filter:** search by name, username, year, note or ID, or show only deleted, closed or group chats.
- **Read without reopening:** opening an archived chat doesn't add it back to your open DMs. To bring one back, right-click it and choose **Re-open in Discord Open DMs**.
- **Browse side by side:** Split View keeps the list next to the chat, so you never lose your place.
- **Control the scan:** pause, resume or stop it while results appear live. Later scans skip what's already covered.
- **Fill in the gaps:** import your Discord Data Package, or add a channel or user ID by hand.

DMArchive can only open chats that Discord still lets your account access.

## Install

Userplugins need a Vencord build from source. You need Git, Node.js 22 or newer, and [pnpm](https://pnpm.io/installation).

1. Get Vencord and this plugin:

   ```bash
   git clone https://github.com/Vendicated/Vencord.git
   cd Vencord
   git clone https://github.com/Omar-Ayman-Ali/vesktop-dm-archive.git src/userplugins/dmArchive
   ```

2. Build Vencord:

   ```bash
   pnpm install
   pnpm build
   ```

3. Load your build:
   - **Vesktop:** go to **Settings → Vesktop Settings → Developer Options → Vencord Location** and select the `Vencord/dist` folder.
   - **Discord desktop:** run `pnpm inject` and pick your Discord installation.

4. Restart the app and enable **DMArchive** in **Settings → Vencord → Plugins**.

To update, run `git pull` in `src/userplugins/dmArchive` and rebuild.

## Use it

Click **DM Archive** under **Friends**, use the titlebar icon, or run `/dmarchive`. Then start a scan from the page header.

| Shortcut | Action |
| --- | --- |
| `Ctrl+Shift+A` | Open or close DM Archive (when you aren't typing in a text box) |
| `↑` / `↓` | Move through the list |
| `Enter` | Open the selected chat |
| `/` | Search the archive |
| `Esc` | Clear the search, then close |

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `showSidebarNavButton` | On | Shows DM Archive under Friends |
| `showTitlebarButton` | On | Shows the titlebar icon |
| `defaultViewMode` | Full Stage | Opens in Full Stage or Split View |
| `closeOnChatOpen` | On | Closes Full Stage after you open a chat |
| `enableShortcut` | On | Enables `Ctrl+Shift+A` |
| `autoSeedFromLocalStores` | On | Fills the archive from local Discord data at startup, with no network calls |
| `keepClickedInPlace` | On | Keeps opened chats in the list while you browse |
| `showDateLabels` | On | Shows dates on rows |
| `showSourceBadges` | On | Shows Deleted, Group and Closed labels |
| `defaultScanDepth` | Fast | Fast, Deep or Exhaustive |
| `searchDelayMs` | 600 | Delay between timeline searches, 500 ms minimum |
| `maxCachedDms` | 10000 | How many archived DMs to keep |

## Your data

The archive is stored on your device. It includes names, dates and short previews of the latest messages. To erase it, open the Manage menu and choose **Reset**. This doesn't delete anything from Discord.

## How it works

1. **Local data:** collects DMs that your Discord client already knows about.
2. **Timeline search:** searches your message history in time windows and remembers the ones it has covered.
3. **Lookups:** checks the remaining known channels and friends one by one.

Scanning and opening chats only read from Discord. The one action that changes your DM list is **Re-open in Discord Open DMs**.

## Related plugins

- [FastSearch](https://github.com/Omar-Ayman-Ali/vesktop-fast-search): faster message search with filters
- [MessageManager](https://github.com/Omar-Ayman-Ali/vencord-message-manager): bulk-delete, edit and export messages

## Feedback

Found a bug or missing something? [Open an issue](https://github.com/Omar-Ayman-Ali/vesktop-dm-archive/issues).

## License

GPL-3.0-or-later. See [LICENSE](LICENSE). Not affiliated with Discord or Vencord.
