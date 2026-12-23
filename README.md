# Switchboard

A **switchboard** for your AI coding-agent conversations — **Claude Code and Codex**, side by side. A single unified app over **your** existing setup: preview and search every conversation instantly (without starting an agent), resume or start sessions in parallel, and pin the important ones.

## Screenshots

![Switchboard in light mode](docs/screenshot-light.png)

![Switchboard in dark mode](docs/screenshot-dark.png)

<img src="docs/conversation-states.webp" width="400">

## Set up

Run this in Terminal:

```bash
curl -fsSL https://raw.githubusercontent.com/adambgordon/switchboard/main/install.sh | sh
```

*Installs the Xcode Command Line Tools if they're missing, clones Switchboard into `~/.switchboard` (to use another folder, set `SWITCHBOARD_DIR` just before `sh`: `… | SWITCHBOARD_DIR=~/src/switchboard sh`), installs Node 26 with nvm or Homebrew if needed, then builds, installs and opens the app.*

And you're done. Keep that folder: the installed app updates from it.

If you cloned Switchboard yourself, run `npm run setup` in that clone instead: the one-liner would make a second one.

**Or ask Claude or Codex.** Clone the repo and navigate to the root directory:

```bash
git clone https://github.com/adambgordon/switchboard.git
cd switchboard
```

Then ask:

```
Set up Switchboard
```

*Installs any missing prerequisites, builds and installs the app, and opens it for you.*

**Or, manually**, in the clone:

```bash
npm run setup
```

Run in a terminal, it opens the app when it finishes. Otherwise, run the `open` command it prints: it names `/Applications/Switchboard.app`, or `~/Applications/Switchboard.app` when `/Applications` isn't writable.

*`npm run setup` checks your Node version, installs dependencies, rebuilds the native terminal module (`node-pty`) against Electron's ABI, packages the app, then installs it to `/Applications/Switchboard.app` — or to `~/Applications/Switchboard.app` if you can't write to `/Applications` (it prints which).*

## Use it like a normal Mac app

Switchboard is a plain `.app` in your Applications folder — no disk image or installer package.

- **Add to your dock** — drag or pin it to your dock like any other application. A Dock pin to a build in the clone's `dist/` folder is moved to the installed app automatically.
- **Quit** — `⌘Q` (automatically ends all live sessions then quits the application)

Because you built it locally, macOS doesn't quarantine it — it opens without the "unidentified developer" warning a downloaded app would trigger.

## Updates

**In the app** — Switchboard updates itself. It checks at startup and every 30 minutes while running; an overdue check runs after waking from sleep. To check immediately, open Preferences → **Updates**. When `main` has moved on, it downloads and builds the new version in the background at low priority (a few minutes), and the new version applies the next time you quit. A dot on the gear (and on the **Updates** row) means an update is ready or needs your attention; while it shows, the gear opens Preferences → **Updates**, where **Relaunch now** applies a ready update straight away, first finishing a newer version if one has landed since. If a new version fails to start, Switchboard goes back to the previous one.

Updates pause while the folder you built from (the clone) has uncommitted changes or isn't on `main`, and resume once it's clean and back on `main`. If you move the clone, the app can't find it: Preferences shows the command to run in its new location.

A copy set up before Switchboard installed itself to Applications needs one manual update: if Preferences shows **Download update**, click it, then **Relaunch**. Later updates are automatic.

**Or ask Claude or Codex:**

```
Update Switchboard
```

*Pulls the latest and rebuilds.*

**Or, manually**, in the clone (`~/.switchboard` if you used the one-liner):

```bash
git pull
npm run setup
```

This works while the app is running: the new build waits beside it and applies when you quit. If the app isn't running, setup installs it straight away. If you set up with the one-liner, running it again does the same. Give it the same `SWITCHBOARD_DIR` if you set one, or it makes a second clone in `~/.switchboard`.

## Requirements

- **macOS** on **Apple Silicon** — built and validated there; Intel is untested.
- **At least one supported agent** on your `PATH` — **[Claude Code](https://claude.com/claude-code)** and/or **Codex** (OpenAI's `codex` CLI). Switchboard reads the sessions each agent writes and drives its CLI; it browses whatever's already on disk and launches whichever agents are installed. Both is the happy path, but either alone works.
- **Node.js 26** — the major in [`.nvmrc`](.nvmrc) (`nvm use` picks it up). Setup checks it, and a newer major isn't supported yet. The one-liner installs it if needed.
- **Xcode Command Line Tools** — the embedded terminal (`node-pty`) compiles native code. Install with `xcode-select --install`.


## What it does

- **Browse** — reads the session files each agent already writes (Claude Code's JSONL under `~/.claude/projects/`, Codex's rollouts under `~/.codex/sessions/`, including the ones Codex compresses once they sit idle), grouped by project folder so a repo's conversations from both agents sit side by side — including those started in its subdirectories and its worktrees; titles and previews update live as a file watcher re-indexes. A Claude Code background continuation appears beside the original (whose transcript stops at the handoff) as its own independently resumable row; repeated handoffs can therefore produce several rows from one lineage. Each background row is marked by a dashed ring around the Claude logo; internal Claude daemons, one-shot runs of either agent (`claude -p` or the Agent SDK, `codex exec`), and delegated Codex sessions, including approval reviews, are omitted. A one-shot Claude session reappears once it is resumed interactively. Recognized Codex subagents are also removed from restored tabs and skipped by Back/Forward. Automatically derived Codex names use a bounded first-line title, including when copied. After the first launch the list appears at once, from a cache of what Switchboard last read, and refreshes in the background. Switchboard owns no conversation data of its own — that cache can always be rebuilt from the session files.
- **Preview without disturbing** — click any conversation to render its transcript instantly from disk. **No `claude` process is started**, so you can click through dozens to find the one you want.
- **Resume / start, explicitly** — the only way to spawn a live process is **Resume** or **New**, each dropping you into a real terminal running the right agent (`claude --resume` / `codex resume`, and so on).
- **New conversation** — `⌘N` (or `⌘T`, or the pencil at the top of the sidebar) opens a chooser in a tab of its own, on the folder of the conversation you're in: type to narrow the folders, pick the agent when more than one is installed, and press `⏎`. Each folder in the sidebar has its own pencil, and its agent logos start a conversation there straight away; ⇧-click either to start in a new window. Preferences → General → **Default agent** sets which agent the chooser opens on.
- **Formatted ⇄ Terminal** — click the view toggle or press **⌘J** in the focused pane to switch between the raw **Terminal** (where you type) and a **Formatted** view that renders both your prompts and the agent's replies as Markdown — with syntax-highlighted code blocks, and the line breaks and lists agents write inside table cells — and stays pinned to the latest message. Markdown, plain-text, and unlabeled code blocks wrap to fit the pane. Blocks tagged with other languages scroll horizontally when needed. Copying from a wrapped block preserves the original line breaks. While a conversation running in Switchboard works, the Formatted view adds each block as it is written and shows what the agent is doing in one place: on the last tool run's summary line when the conversation ends in one of its own (not a subagent's) (the call in progress and **Running…**, or **Working…** / **Thinking…** between calls; **Waiting for you** while its dot says it is waiting on your reply), otherwise, while it works, on a quiet **Thinking…** or **Working…** line at the end. If the conversation is not live, **⌘J** resumes it and focuses its terminal. The chosen view and each Formatted reading position stick per conversation while the app is open, and the reading position holds when the pane is resized or zoomed; hovering a link reveals its URL.
- **Copy from the transcript** — in the **Formatted** view, ⌘C preserves Markdown formatting only when selected non-whitespace content extends beyond either end of the complete component. Exact and partial selections copy its content without its outer markers; nested styles are evaluated independently. Selected whitespace and code indentation are preserved; boundary whitespace may sit outside formatting markers and lose its styling. Trailing selected line breaks remain literal newlines; Markdown destinations may hide the final empty lines. Multi-item lists keep complete items’ markers; table selections use tabs/newlines unless selected non-whitespace content extends beyond either end of the whole table. In Markdown mode, eligible formatting inside cells survives even in tab-separated output. Multi-cell fields containing tabs, newlines, or quotes are quoted; a single cell stays unquoted. Selections crossing speaker sections gain attribution. Only expanded tools and the displayed portion of clamped results participate. Passages containing retained Markdown escape only the literal characters that would otherwise become formatting, and may use character references at formatting boundaries; plain-text destinations show that syntax. Bare-only selections stay literal. If Markdown serialization fails, the entire selection quietly falls back to plain text using the same visibility rules. **Preferences → General → Default copy behavior** picks Markdown (the default) or plain text, and **⇧⌘C** copies a selection in the other one.
- **Copy buttons** — hover a turn, code block, table, or tool input/result for its copy button; the transcript footer also offers **Copy entire conversation**. Turn and conversation copies include prose and image labels, always exclude tools, and preserve complete formatting when **Default copy behavior** is Markdown. **Copy table** copies the complete Markdown table or tab-separated plain text. Code, JSON, and result buttons always copy the complete bare payload, including content hidden by a result’s clamp. Right-click inline code for **Copy Code**. Each button flashes a check when copied.
- **Copy a link target** — right-click any link in the **Formatted** view for **Copy Link** (or **Copy Path**, for a file path). Web links also offer **Open Link in Browser**; only `http(s)` opens, so a path can be copied but never launched.
- **Tabs, a split, and extra windows** — keep several conversations open at once. Clicking one previews it in a **replaceable** tab (shown italic), so browsing a list doesn't pile up tabs; double-clicking it, resuming it, or typing in it makes that tab stick. Tabs wrap onto more rows as they accumulate, or stay in a single horizontally scrolling row with **Preferences → Appearance → Tab overflow → Scroll**. Tabs keep their width when a session starts or stops, go bold when their conversation needs you, and drag to reorder — across the split, or out into a window of their own. **Split Right** puts a second pane beside the first; **Move to New Window** opens a conversation on its own, sidebar hidden until you click the sidebar button in the title bar. ⌘-click or ⇧-click tabs to select several and close, move, pin or stop them together, and `⇧⌘T` reopens what you last closed. Closing the tab you're on returns to the tab you viewed before it. Closing the tab of a new conversation that has written nothing — and that nobody has typed into — also stops it; ⌥-click a running tab's × to stop any conversation as you close it. A conversation is only ever open in **one** place — asking for one that's already open takes you to it rather than opening a second copy. Your tabs come back where you left them after a restart, as transcripts — nothing is resumed on your behalf, so no agent starts running because you reopened the app. On by default; turn it off at **Preferences → Appearance → Tabs and split view** for one conversation at a time.
- **Your own liveness dot color** — the dot is cobalt by default; pick another at **Preferences → Beta Features → Liveness dot color**, and the rewind arrow puts it back. Only the dot changes: Resume stays cobalt. Whatever you pick is nudged if it needs to be to stay legible against both light and dark backgrounds — a pale yellow would otherwise vanish on the light sidebar — and the two sample dots beside the picker show the result on the sidebar. The selected row, which inverts its theme, gets its own placement against its fill, and so does a picked row.
- **A sidebar of folders** — conversations are grouped into collapsible project folders, or switch the sidebar to **All** for one list. Drag the divider to resize the sidebar. **All** can go narrower because it has fewer toolbar buttons, and it remembers your chosen width when **Folders** needs more room. Rows are one line each by default — hover one for its preview, folder, and last activity — or pick **Spacious** at **Preferences → Appearance → Sidebar** to see those inline. Each list starts where each conversation began, newest first, and holds still: activity never reorders it. Drag rows within their folder and drag folders by their header to arrange them your way; ⌘-click or ⇧-click rows to pick several, then drag them together or act on them all from the menu; **Resume** lifts a conversation to the top, and so does unpinning it. To keep running conversations on top, turn on **Preferences → Beta Features → Move stopped conversations down**: turning it on moves them above the rest, and while it's on, a conversation moves down past the running ones when it stops. Each folder shows its latest few, with **Show more** for the rest; running conversations and the one you're looking at always show. Folders past the first eight start collapsed when the app opens, and folder headers stick to the top while you scroll through them. A cobalt dot tracks each live conversation's turn-state — working, waiting on your reply, finished-unread, or seen — and a conversation that needs you goes bold, in the sidebar and in its tab.
- **Pin** — pinned conversations sit at the top of their folder (or of the All list) in an order you drag, and persist across restarts.
- **The bell** — the bell in the title bar collects everything that needs you: it fills while anything does, and its dot pulses when an agent is waiting on your answer and turns solid when a turn finished unread. Hover it for the list, questions first, and jump straight in or mark each one read.
- **macOS notifications** — the installed app shows a banner when a conversation **needs input** or a turn **finishes**. Both are on by default; turn either off in **Preferences → Notifications**. They cover live Claude Code and Codex conversations started or resumed in Switchboard, and macOS asks you to allow **Switchboard Notifications** the first time a terminal starts. A conversation visible in either pane of the focused window stays quiet. Click a banner to return to its conversation. **Banner detail** defaults to **Conversation title**. Choose **Generic** for just the agent and event, or **Message preview** for an excerpt when available; the page shows an example banner for the choice. Both alert types follow that sender’s sound setting in **System Settings → Notifications**.
- **Conversation menu (⋮)** — each row's **⋮** button, a right-click on the row, or a right-click on its tab opens the same menu: resume, open to the side or in a new window, pin/unpin, rename, **Session details**, mark read or unread, and stop. Opened on several picked rows or selected tabs, it acts on all of them, and each command says how many it will change. **⌥-click** a live row, its tab, its terminal, or its Formatted view to mark it unread directly.
- **What's new** — a short click-through tour of what changed appears once per release, showing only what you haven't seen; reopen it any time from **Preferences → Updates**.
- **Rename & inspect** — click a conversation's title at the top of the pane (or right-click a row → **Session details**) to open an info card: agent, folder, git branch, model, message count (visible human/agent prose or image messages, not tool plumbing), compaction count, size, duration, token usage (per-agent categories) plus current context size, last activity, and session ID — values are selectable to copy (and session ID has a one-click copy). A nonzero compaction count also appears below the conversation title. Rename **in place** right in the heading — press **Enter** to save. Renames are real and go through each agent's *own* store — Claude Code's title record (carries into `claude --resume`), Codex's app-server `thread/name/set` — never a Switchboard-private one.
- **Search, two kinds** — fuzzy search *across* conversations (titles, previews, directories; the rail's magnifier), and find-in-conversation (`⌘F`) that highlights matches in human and agent messages, including their code blocks. Tool sections are excluded, whether collapsed or expanded.
- **Navigate by keyboard** — switch conversations with `⌥⌘↑` / `⌥⌘↓` (the main pane stays focused, so you can type or hit `⏎` to resume), app-wide back/forward through the conversations you visited (also the arrows at the top left, which dim when there's nowhere to go), and more (see below). Each step shows the conversation as you last left it, Formatted or Terminal; switching between the two is not a step. History follows a tab wherever it lives and reopens a closed tab as a preview; a step never starts an agent or takes a terminal from another window. Navigation history resets when you quit.
- **Help** — **Preferences → Help** suggests asking Claude Code or Codex about Switchboard itself, since its code and docs are public, and links to opening a GitHub issue. If Codex lists conversations whose files Switchboard can't find, or whose history starts in another file, a notice at the top of the sidebar says how many and why, in text you can select and paste into a conversation; dismiss it with its ×, and it comes back only if the count grows.
- **Light & dark** — neutral light and near-black dark themes; **System** follows the macOS appearance live. Flip from the title-bar toggle or Preferences → Appearance, where you can also pick a light or dark **dock icon** independent of the theme.

_For the design rationale and implementation invariants, see [`AGENTS.md`](AGENTS.md)._

## Keyboard

| Key | Action |
| --- | --- |
| `⌘N` / `⌘T` | New conversation — a chooser tab on the folder you're in (`⌘T` with tabs on) |
| `⌘F` | Find in the focused conversation (search across conversations from the rail's magnifier) |
| `⌘J` | Toggle Formatted / Terminal in the focused pane; resume if not already live |
| `⏎` / `⇧⏎` | In the find bar: next / previous match |
| `⌥⌘↑` / `⌥⌘↓` | Previous / next conversation — lands focused in the main pane (type right away, or `⏎` to resume) |
| `⏎` | Resume the selected conversation from its transcript — or, if it's already live, focus into its terminal |
| `⇧⌘U` | Mark the selected conversation read / unread |
| `⌥-click` | Mark a conversation unread — a live row in the list, its tab, its terminal, or its Formatted view |
| `⇧⌘C` | Copy the Formatted selection in the other format — plain text, or Markdown if **Default copy behavior** is Plain text |
| `⌘[` / `⌘]` | Back / forward through visited conversations across all windows |
| `⌘W` / `⇧⌘W` | Close the focused tab group (or current tab) / close the window |
| `⇧⌘T` | Reopen the last closed tab (or tabs) |
| `⌘1`–`⌘9` | Jump to a tab by position |
| `⌥⌘←` / `⌥⌘→` | Previous / next tab (wraps, and continues across the split) |
| `⌘\` | Split the view, or close the split |
| `⇧⌘N` | New window, on a new-conversation chooser |
| `⌘-click` / `⇧-click` | On a tab or a sidebar row: add it to the selection / select the run up to it |
| `⌘,` | Open Preferences (the title-bar gear opens the same dialog) |
| `⌘?` | Open Preferences to the Shortcuts page |
| `Esc` | Close the find bar / clear the query and close search / close menu / close the chooser / close Preferences |
| `⌘Q` | Quit — ends all live sessions |
| `⌘+` / `⌘−` / `⌘0` | Zoom in / out / reset |
| `⌘R` | Refresh the current view — forces a clean redraw without reloading; Codex Terminal returns to the latest output |

## Develop

To work on Switchboard itself, skip the packaged app and use the hot-reload loop:

```bash
npm install
npm run rebuild      # rebuild node-pty for Electron's ABI (first run / after an Electron bump)
npm run dev          # launch with hot reload
```

Run several dev instances side by side by labeling each window:

```bash
SWITCHBOARD_DEV_LABEL=wip npm run dev   # tags the window title + title bar
```

Quality gates:

```bash
npm run typecheck    # tsc over main (node) and renderer (web) projects
npm test             # vitest — unit tests (parser, indexer, liveness, theme, rename, …)
npm run test:tabs-ui  # native Electron tab rendering, zoom, drag, overflow, and hairline regression
npm run test:rail-ui  # native Electron sidebar drags, multi-selection, autoscroll, sticky headers, and folder pencils
npm run test:copy-ui  # transcript copy events, Markdown fidelity, pointer selection, clipping, and reading position
SWITCHBOARD_SMOKE=1 node_modules/.bin/electron .   # headless boot check: node-pty spawns + renderer loads
```

The tab rendering check mounts the real tab component with sample conversations, exercises native zoom commands and hold-and-reverse drags in both themes, and compares horizontal and vertical border coverage. The sidebar check does the same for the real sidebar: row and folder drags, Escape cancel, edge autoscroll, the drag clone against the sticky headers, the folder pencils, picking rows and dragging them as a group, and folders easing open and closed, in both themes and at several zoom levels. Both require a macOS graphical session and leave screenshots and measurements in the printed temporary directory. The copy check uses real copy events and re-renders copied Markdown to verify its text and formatting, without changing the system clipboard.

`npm run screenshots:readme` launches a made-up instance for the README screenshots: a temporary home with sample conversations, stand-in agents that start nothing, and sample project folders under `/Users/Shared/demo` that it removes when you quit it.

> `npm run package` (which `npm run setup` wraps) rebuilds `dist/mac-arm64/Switchboard.app` from scratch but does **not** install it; only `npm run setup` installs (or stages) the app. `npm run build` alone refreshes `out/` for `npm run dev` and touches neither.

## Architecture

```
native/notifications/      bundled macOS notification sender (built by scripts/package-notifications.cjs)
build/                     app icon — icon.svg (source) → icon.png + icon.icns
scripts/                   rebuild-native.mjs (node-pty ABI) · setup.mjs (one-shot build + install) · tab-/rail-/copy-rendering (native UI checks) · readme-screenshots
src/
  shared/                  types.ts (IPC contract + data types) · messageCount.ts (canonical visible-message count)
  main/                    Electron main process (Node)
    launchHealth.ts        the main entry: counts the launch (for rollback), then loads index.ts
    index.ts               window, security (CSP lives in index.html), lifecycle, dev dock icon, boot self-test (SWITCHBOARD_SMOKE)
    ipc.ts                 IPC handlers; owns the file watcher + PtyManager
    desktopNotifications.ts native notification preferences and delivery records · notificationTracker.ts (fresh events) · notificationSender.ts (helper transport)
    navigation.ts          app-wide visit routing + guarded playback (navigationHistory.ts = pure history transitions)
    menu.ts                custom app menu — ⌘R→Refresh (no reload roles), File/View/Window
    windowState.ts         persists window bounds/position across launches
    trafficLights.ts       re-aligns the native traffic lights to the page zoom (renderer pings on resize)
    updater.ts             self-update: git ls-remote check, clone gate, background build (updater-core.ts = pure helpers)
    updateChecks.ts        shared update-check cache, coalescing, and 30-minute background schedule
    updateRunner.ts        background update lifecycle: build on a newer main, phases, retry
    install-core.ts        install / stage / swap / handoff / launch-health rules (pure) · install-fs.ts (their filesystem half)
    installer.ts           the installer setup.mjs runs under node · selfInstall.ts (handoff, rollback, swap at quit, relaunch)
    dock-core.ts           one-time Dock fix rules (pure) · dockFix.ts (moves a dist/ Dock tile to the installed app)
    sessions/              parser · indexer · watcher · rename · codexParser · codexThreadsDb · codexSessionIndex · codexRename  (read ~/.claude/projects + ~/.codex/sessions)
                           · codexRollout (Codex's plain and zstd-compressed rollout files)
                           · projectRoot (which project folder each working directory belongs to)
                           · metaStore (the sidebar-metadata cache kept across launches) · sessionWorker + sessionWorkerClient + jobQueue (parsing off the main thread)
                           · transcriptTail (transcript reads that parse only what a file appended)
    pty/manager.ts         spawns login shells, types the agent command; holds the live-session cap (configurable, default 8)
    pty/evictionPolicy.ts  which live terminal the cap may stop — turn-state and real use, never terminal output
    pty/codexInputNotifications.ts  scans explicit Codex OSC 9 question/approval notifications for live-dot liveness
    pty/agentEnv.ts        removes inherited agent runtime identity while preserving explicit configuration (pure, unit-tested)
    pty/bootCommand.ts     per-agent boot command + Ctrl-E/Ctrl-U line-clear so stray prompt content can't fuse onto it (pure, unit-tested)
  preload/index.ts         contextBridge → typed window.api (contextIsolation on)
  renderer/                React 18 + Vite
    App.tsx                two-column layout + state orchestration (per-conversation view memory, app-wide navigation adapter)
    components/            TitleBar · AttentionBell · MainPane · PaneHeader · TabStrip · ChooserView · TranscriptView · TranscriptSearch ·
                           TerminalDeck/TerminalView · Sidebar/SidebarHead/SidebarGroupHeader · ConversationRow · ResizeHandle ·
                           SettingsModal · WhatsNewModal · UpdatesSetting · AppVeil · TooltipLayer · …
    lib/                   useSessions · usePtys · usePins · useSeen · useWindowFocus/focusSync · useLayout · useTheme · useDarkIcon · useTranscript/transcriptCache/transcriptDelta ·
                           sidebarModel · railFilter/useRailHidden · rowRank/useRowRank · useSidebarPrefs · useBlockReorder/blockReorder · paneModel/usePaneLayout · recentTabs ·
                           conversationMenu · closedTabs · chooserTab/chooserDirs · attention · onceTasks ·
                           useAppNavigation · useMaxLiveSessions · useMarkdownCopy · useSyncedAnimation/animationSync · useRailFlip ·
                           useTranscriptSearch · useAutoHideScrollbar · messageGroups · clipboard · copyFallback · mdCopy/mdCopyInline/mdCopyDom/mdCopyAst ·
                           maxLiveScale · fuzzy · findMatches · ptyStream · format
    styles/                tokens.css (design system) + per-zone CSS
```

Everything the UI shows is derived from the session files each agent writes (Claude Code's JSONL, Codex's rollouts + its `state_*.sqlite` for titles) — Switchboard never owns conversation data. A `chokidar` watcher re-indexes on change, which is what keeps the pane titles and the Formatted view live; for a conversation running in Switchboard, the Formatted view also hears of each change without waiting for the re-index, and reads only the lines appended since its last read. To make relaunching instant, the sidebar metadata it derives is also cached in the app's own data folder and re-checked against each file's size and modification time; parsing runs in a worker thread so the window stays responsive while it does.

> Deeper reference for contributors: [`docs/architecture.md`](docs/architecture.md) (module map + state), [`docs/design.md`](docs/design.md) (visual / UX invariants), and [`docs/gotchas.md`](docs/gotchas.md) (subsystem traps).

### Why a login shell?

A GUI Electron app inherits a minimal `PATH` (no `~/.local/bin`, no Homebrew), so invoking `claude` directly fails. Switchboard spawns your **login + interactive shell** (`$SHELL -l -i`) — which sources your profile and gets the real `PATH` — then types the `claude` command into it. Bonus: when `claude` exits you're left at a normal prompt, exactly like Terminal.app.

## Security

`contextIsolation: true`, `nodeIntegration: false`. The renderer talks to the main process only through the typed `window.api` bridge. A CSP restricts the renderer to local resources; external links open in the system browser.

## Notes / limitations

- macOS-first (built and validated on macOS + Apple Silicon, Electron 42, Node 26).
- `node-pty` is a native module; `npm run rebuild` matches it to Electron's ABI.
- **Concurrent resume:** resuming a conversation that is *also* live in an external terminal is not guarded — two processes appending to one JSONL will interleave. For now, avoid it.
- The Formatted view is read-only and updates a block at a time, as the agent writes each one to disk, not keystroke-by-keystroke. A find match must fall within a single rendered text node, so a phrase split across styled runs (e.g. a bold word) won't match.
- Codex rebuilds terminal scrollback after a resize. Switchboard caps that replay at 1,000 rows to keep resizing responsive — dragging the split divider or resizing the window rebuilds it each time — so use the Formatted view for reliable full-history reading in longer conversations.
- **Liveness is derived primarily from transcript turn-state**, not generic terminal output: the live dot reads working / waiting-on-you / finished-unread / finished-seen. Explicit Codex OSC notifications are the narrow exception, covering questions and approvals in Switchboard-owned terminals that are absent from the rollout. Claude permission prompts and a `claude` crash whose shell survives still cannot be distinguished from working state.
- **LaTeX math** renders in the Formatted view for both agents (`\(…\)` / `$…$` inline, `\[…\]` / `$$…$$` display). Detection is deliberately conservative, and applies **per text block** (a message can hold several, and each is judged on its own): a block counts as math only if it contains a display equation whose delimiters are alone on their own lines, and a bare `$…$` counts only in a block that also wrote display math with `$$`. Code — fenced, indented, or inline — is excluded entirely, so a LaTeX sample stays a sample. That leaves `\[DEBUG\]`, `sed`/`jq` expressions, and `$PATH` alone, at the cost of occasionally showing real math as source, which is the intended trade.
- The renderer bundle is ~2 MB (react-markdown + xterm.js); KaTeX is a separate chunk loaded only when a conversation actually contains math.
