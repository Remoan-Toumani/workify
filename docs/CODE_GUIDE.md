# Workify code guide

Workify is a Windows tray app built with Electron. It reads the prompts you sent to Claude Code and Cursor and the commits you made, groups them into work sessions, and turns each session into a Clockify time entry with project, task, tags and a description. It then tops the day up with "waiting for tasks". You review every entry before anything is sent. A second page, Tracker, adds entries by hand and lists what is already in Clockify.

This guide explains how the code is put together. For a quick start, see the [README](../README.md).

## Contents

1. [Stack and commands](#stack-and-commands)
2. [Project layout](#project-layout)
3. [Architecture](#architecture)
4. [How a day is planned](#how-a-day-is-planned)
5. [Data sources](#data-sources)
6. [Clockify integration](#clockify-integration)
7. [AI descriptions (Gemini)](#ai-descriptions-gemini)
8. [Main process](#main-process)
9. [Renderer](#renderer)
10. [Settings and stored data](#settings-and-stored-data)
11. [Security](#security)
12. [Testing and dev tools](#testing-and-dev-tools)
13. [Building](#building)
14. [Gotchas](#gotchas)

---

## Stack and commands

| | |
|---|---|
| Runtime | Electron 45 (Chromium + Node 24) |
| Language | Plain JavaScript (CommonJS in the main process, a classic script in the renderer). No build step, no framework. |
| Runtime dependencies | `electron-updater` (updates from GitHub Releases). SQLite comes from Node's built-in `node:sqlite`, HTTP from `fetch`. |
| Dev dependencies | `electron`, `electron-builder` |

```
npm start        # run the app (development)
npm test         # unit tests (node --test)
npm run icons    # redraw assets/icon.png, tray.png, tray@2x.png
npm run dist     # build the Windows installer and latest.yml into dist/ (publishes nothing)
node --env-file=.env scripts/dry-run.cjs 2026-12-03   # plan a day in the terminal, sends nothing
```

The first time it runs in development, the app copies `CLOCKIFY_API_KEY` and `GEMINI_API_KEY` from `.env` into its settings, but only while no Clockify key is saved.

## Project layout

```
src/
  core/                 Logic with no Electron dependency (testable with plain Node)
    defaults.js         Default settings
    shared.js           Date/time helpers shared with the renderer (UMD: require() or <script>)
    util.js             Paths, secret redaction, tokenising, deepMerge
    clockify.js         Clockify REST client, catalog loading, entry mapping
    collectors/
      claude.js         Claude Code transcripts -> events
      cursor.js         Cursor chat database -> events
      git.js            git log -> events; repository root lookup
    sessions.js         Events -> work sessions
    split.js            A session -> pieces of work (by commits, or by the AI's grouping)
    match.js            Project suggestion, task guess, fallback description
    planner.js          Builds a day's drafts; sends drafts to Clockify
    ai.js               Gemini: splits sessions by topic, writes descriptions, picks tasks
    detect.js           Folders used recently (for Settings)
  main/
    main.js             Electron main process: window, tray, IPC, reminder, startup
    preload.js          contextBridge API exposed to the renderer as `api`
    store.js            settings.json (encrypted keys) and ledger.json
    updater.js          Update check, download and install (electron-updater)
  renderer/
    index.html          Shell: top bar, tabs, <main>, toast
    app.js              The whole UI: state, views, components
    styles.css          All styles
scripts/
  dry-run.cjs           Plan a day from the terminal
  clockify-list.mjs     Print workspaces, projects and tasks
  make-icons.cjs        Draws the icons with a tiny PNG encoder
test/core.test.js       Unit tests
assets/                 icon.png (256 px), tray.png (16 px), tray@2x.png (32 px)
```

## Architecture

```mermaid
flowchart LR
  subgraph Renderer["Renderer (sandboxed)"]
    UI["app.js<br/>Day · Tracker · Settings"]
  end
  subgraph Main["Main process"]
    IPC["main.js<br/>IPC handlers, tray, reminder"]
    Store["store.js<br/>settings.json, ledger.json"]
    Core["core/<br/>planner, collectors, sessions,<br/>clockify, ai"]
  end
  UI -- "window.api (preload.js)" --> IPC
  IPC --> Store
  IPC --> Core
  Core --> Claude[("~/.claude/projects")]
  Core --> Cursor[("Cursor state.vscdb")]
  Core --> Git[("git repositories")]
  Core --> Clockify(["Clockify API"])
  Core --> Gemini(["Gemini API"])
```

All file access, network calls and secrets stay in the main process. The renderer only calls the functions in `preload.js`, and it never receives the API keys.

### IPC channels

| Channel | Preload function | Does |
|---|---|---|
| `settings:get` | `getSettings()` | Settings without the keys, plus `hasClockifyKey` / `hasAiKey` |
| `settings:save` | `saveSettings(s)` | Saves; an empty key field means "keep the saved key" |
| `catalog:get` | `getCatalog(refresh)` | User, workspaces, projects with tasks, tags, recent entries (cached) |
| `plan:day` | `planDay(date)` | Builds the drafts for a logical day |
| `plan:describe` | `describe(drafts)` | Gemini split, descriptions and task picks → `{ model, results: [{ ids, parts }] }` |
| `plan:merge` | `describeMerge(req)` | One description (and task) for entries being merged → `{ model, description, taskId }` |
| `plan:push` | `push(drafts)` | Creates the entries in Clockify and records them in the ledger (a merged entry also records the ids it was made from) |
| `entries:list` | `listEntries(page, size)` | One page of your Clockify entries, newest first |
| `entries:create` | `createEntry(entry)` | Creates one manual entry |
| `entries:delete` | `deleteEntry(id)` | Deletes an entry in Clockify |
| `folders:detect` | `detectFolders()` | Folders used in Claude Code / Cursor in the last 30 days, with a suggested project |
| `folders:pick` | `pickFolder()` | Native folder dialog |
| `nav` (main → renderer) | `onNavigate(cb)` | Opens today's Day page, used by the tray menu and the reminder |
| `update:status` | `getUpdate()` | The updater's current status (the renderer asks once at start) |
| `update:download` | `downloadUpdate()` | "Update now" / "Try again": download, verify, install, restart |
| `update:later` | `updateLater()` | Hides the bar; the same version is not offered again until Workify restarts |
| `update` (main → renderer) | `onUpdate(cb)` | Every change of the update status |

## How a day is planned

`planner.planDay({ date, settings, catalog, clockify, ledger })` in `src/core/planner.js`:

```
window      dayWindow(date, startHour)            05:00 → 05:00 next day by default
   │
collect     claude + cursor events in the window   { time, source, kind: prompt|activity, text, cwd }
            git commits of every repo involved     { time, source: 'git', kind: 'commit', text, hash, cwd }
   │
resolve     cwd → project folder                    deepest folder mapping, else git root, else cwd
            excluded folders dropped                mapping.ignore === true (covers everything inside)
            mergeSubfolders()                       a non-git subfolder joins the outer folder of the same day
   │
sessions    buildSessions()                         see the rules below
   │
drafts      one draft per session                   project, task, tags, billable, fallback description
            splitDraft()                            split at commits into pieces of work (see below)
            existing Clockify entries of the day    a draft ≥ 50 % covered by them, or in the ledger, is unticked
            waiting draft                           placeWaiting() fills up to the target
```

### Session rules (`sessions.js`)

All values come from `settings.sessions` and can be changed in Settings.

- Events of one project folder are sorted by time. A pause longer than **45 min** (`gapMinutes`) starts a new session.
- Start = first event − **10 min** (`leadMinutes`), or − **30 min** if the first event is a commit (`commitLeadMinutes`), then rounded down to 5 minutes.
- End = last event + **10 min** (`tailMinutes`), then rounded up to 5 minutes. A session is at least **15 min** long (`minMinutes`).
- Sessions are clipped to the day window.
- Sessions of different projects never overlap: a later session starts where the earlier one ends. If less than 15 minutes would remain, it is dropped and reported as a warning.
- "Activity" events (Claude replying or running tools) extend sessions like prompts do, but carry no text.

### Splitting a session into pieces of work (`split.js`)

One session often holds several unrelated pieces of work (a column in one table, then filters in another module, then upload rules). Each piece becomes its own entry. There are two ways to group a session's prompts and commits, and one way to lay the groups out in time.

- **By commits (`groupByCommits`, no AI).** Used when the day is planned, so it is also what is left when the AI is off, busy or out of free requests. Each commit closes a piece, and the prompts before it belong to it. A commit within 15 minutes of the previous one, with no prompt between them, joins its piece. Prompts after the last commit form a piece of their own. Pieces whose commits are about the same work are joined (`similarCommits`: the same conventional-commit scope, like `feat(leads):`, or at least 60 % of the words of the shorter subject in common).
- **By topic (AI).** See [AI descriptions](#ai-descriptions-gemini). The AI regroups the whole session and may join or split what the commits suggested.
- **Layout (`layoutGroups`).** Consecutive items of one group form a run. A run lasts until halfway to the next run (rounded to 5 minutes); the first run starts at the session start and the last ends at the session end. A group's length is the sum of its runs. A group shorter than `minMinutes` (or beyond the 5th or 6th piece) joins the group worked on just before it. The groups are then placed back to back from the session start, in the order the work began. The total time of the session never changes, and no piece is repeated.

Parts of a split session get ids `sessionId#0`, `sessionId#1`, … and share `sessionId`. A session that stays whole keeps `id === sessionId`.

Git's own stash commits (`index on …`, `untracked files on …`, `WIP on …`) are not work. `git log` runs with `--exclude=refs/stash`, and the subjects are filtered as well.

### Draft fields

| Field | Meaning |
|---|---|
| `id` | `projectKey|start` for work (`…#k` for the parts of a split session, the source ids joined with `+` for a merged entry), `waiting|date` for waiting. Also the ledger key. |
| `sessionId` | `projectKey|start` of the session the draft comes from. Parts of one session share it. |
| `kind` | `work` or `waiting` |
| `projectPath`, `folderName` | The project folder |
| `start`, `end` | Epoch milliseconds |
| `projectId`, `taskId` | Clockify ids. From a folder mapping, else a suggestion (`suggested: true`). |
| `autoTask` | `true` when no mapping fixes the task, so the AI or guess may pick it |
| `billable` | Copied from the Clockify project, as Clockify does |
| `tagIds` | `settings.tags.work`, or `settings.tags.waiting` for the waiting draft |
| `mapped` | The folder has a mapping |
| `selected`, `note` | Ticked or not, and why not |
| `inClockify` | Already sent (ledger) or ≥ 50 % covered by entries in Clockify |
| `evidence` | `{ prompts: [{time, source, text, areas?, branch?}], commits: [{time, hash, text, areas?}], activity }`. Text is redacted and cut to one line. `areas` are the folders a commit changed (up to 6) or that Claude Code edited answering a prompt (up to 4), most changed first, relative to the repository. `branch` is the git branch Claude Code was on. Both are left off when empty. |

The renderer adds `mergedIds` to an entry made with **Merge with AI**: the ids of the entries it replaced, recorded in the ledger with it. It also adds UI flags: `userEdited` (description typed by hand, AI leaves it alone), `touched` (anything changed by hand: description, times, project, task, tick; the AI no longer splits that session again), `ai`, `manual` (waiting times edited by hand), `userUnchecked`. Changing the project of one part changes it for every part of the session with the same project.

### Choosing project, task and description (`match.js`)

- **Project suggestion:** the folder name is split into tokens and matched against project names. Projects you logged to recently rank higher. With no match the draft starts unticked as a "New folder".
- **Task guess (no AI):** task-name tokens are matched against the prompt and commit text (URLs and paths removed first) and the words of the folders the work changed (`areas`: `src/app/web-content` gives "web content"). It uses its own stop words (`TASK_STOP`), so a task may be called "Projects" or "Web content", which project matching ignores. With no match it takes the task you used most recently in that project, then a task called "General".
- **Fallback description:** the commit subjects without their `type(scope):` prefix, joined with `;` (of similar commits only the latest is kept), else the first line of the first prompt.

### Waiting for tasks (`shared.placeWaiting`)

```
need = target − (ticked work + entries already in Clockify)     rounded to the minute; none if < 5 min
start = end of the latest block                                 (or the usual start time if there are none)
if start + need passes the end of the day → end at the earliest block's start instead
```

The renderer runs the same function (`recalcWaiting`) on every change: tick, time, duration or target. Once you edit the waiting times by hand it stops moving.

### Sending

`pushDrafts()` sends the ticked drafts one by one with `entryBody()`, which checks that there is a project and that end > start. The ids that succeed go into `ledger.json`, and for a merged entry its `mergedIds` too, so scanning the day again does not offer its parts as new work (a merge of entries far apart would otherwise leave a part less than 50 % covered). Before sending, the renderer refuses ticked drafts that have no project or end before they start, and its confirmation dialog warns about entries that overlap.

## Data sources

### Claude Code (`collectors/claude.js`)

- Files: `~/.claude/projects/<encoded path>/<session>.jsonl`, or under `CLAUDE_CONFIG_DIR` if it is set. Only files changed since the start of the window are read, streamed line by line.
- Each line's timestamp is cut out of the raw text before `JSON.parse`. Lines can be megabytes of tool output, so this is the main speed-up.
- **Prompt:** `type: "user"`, `message.role: "user"`, not `isSidechain`, `isMeta` or `isCompactSummary`, has text and no `tool_result`, and does not start with slash-command or system markers (`<command-`, `<system-reminder`, "This session is being continued…", and others).
- **Edited files:** the `file_path` of `Edit`, `Write`, `MultiEdit` and `NotebookEdit` tool calls in Claude's replies is added to the `files` of the prompt being answered, relative to `cwd` (files outside it are left out). The planner turns them into `areas`. The prompt also keeps `gitBranch` as `branch`.
- **Activity:** every other user/assistant line, at most one per minute per file.
- `cwd` comes from the line itself. Git Bash spellings like `/c/Projects/x` are normalised to `C:\Projects\x`.
- Claude Code deletes transcripts older than 30 days by default, so older days have no prompts.

### Cursor (`collectors/cursor.js`)

The global database `%APPDATA%\Cursor\User\globalStorage\state.vscdb` can be several GB. It is opened read-only, and only indexed lookups are used.

| Where | What |
|---|---|
| `composerHeaders` table | One row per chat: `composerId`, `workspaceId`, `createdAt`, `lastUpdatedAt`, `value` (JSON with `workspaceIdentifier.uri.fsPath` and `trackedGitRepos`) |
| `cursorDiskKV` key `composerData:<id>` | The chat. `fullConversationHeadersOnly[]` has `{ bubbleId, type (1 = user, 2 = AI), createdAt, grouping.textPreview }` |
| `cursorDiskKV` key `bubbleId:<chatId>:<bubbleId>` | One full message, read only when a header lacks its text or time |
| `workspaceStorage/<id>/workspace.json` | Folder of a workspace id, as a last resort |

Older Cursor versions have no `composerHeaders` table and keep `conversation[]` inside the chat. Both shapes are handled.

### Git (`collectors/git.js`)

- Repositories: the git roots of every folder used that day, plus every mapped folder that is not excluded.
- `gitTop(dir)` runs `git rev-parse --path-format=absolute --show-toplevel --git-common-dir`. A worktree resolves to its main repository. Results are cached.
- `git -c core.quotepath=false log --exclude=refs/stash --all --no-merges --name-only --since/--until` (widened by a day), each commit as `\x1e%H\x1f%at\x1f%ae\x1f%s\x1f` followed by the files it changed. The files become the commit's `areas` (`util.areasOf`: their folders, most changed first, top-level files left out). Commits are then filtered by author time inside the window and by author email (`settings.authorEmails` plus the repository's `user.email`). The same commit on several branches (same author time and subject) counts once.
- Every git call uses `windowsHide: true`, so no console windows flash.

## Clockify integration

`src/core/clockify.js`, base URL `https://api.clockify.me/api/v1` (configurable), header `X-Api-Key`.

| Call | Used for |
|---|---|
| `GET /user` | User id, name, active workspace, `settings.weekStart` |
| `GET /workspaces` | Workspace list |
| `GET /workspaces/{ws}/projects?archived=false&hydrated=true` | Projects with their tasks |
| `GET /workspaces/{ws}/tags?archived=false` | Tags |
| `GET /workspaces/{ws}/user/{uid}/time-entries?page-size=200` | Recent entries: style examples, what each task covers, usage ranking, default tags |
| `GET …/time-entries?start=…&end=…` | Entries already logged on the planned day |
| `GET …/time-entries?hydrated=true&page=…&page-size=50` | Tracker history, with project, task and tag names |
| `POST /workspaces/{ws}/time-entries` | Create an entry |
| `DELETE /workspaces/{ws}/time-entries/{id}` | Delete an entry (Tracker) |

- Lists are paged with `page` and `page-size=200` until a short page comes back.
- Timestamps are sent as `yyyy-MM-ddTHH:mm:ssZ`, without milliseconds (`iso()`).
- **Retries (`send`)**: GET retries up to 3 times on network errors, 429 and 5xx. POST and DELETE retry only on 429, or when the connection failed before the request was sent, so an entry is never created twice.
- **Catalog (`loadCatalog`)**: `{ user: {id, name, weekStart}, workspaces, workspaceId, projects: [{id, name, color, billable, tasks: [{id, name, status}]}], tags, recent, fetchedAt }`. The main process caches it. On first load it also fills in the workspace, the waiting task (the first active task matching `/waiting/i`) and the default tags (`inferDefaultTags`: the most common tag set on your recent work and waiting entries).
- `toEntry()` turns a hydrated entry into `{ id, start, end, running, description, projectId, projectName, projectColor, taskId, taskName, tagIds, tagNames, billable }`.

## AI descriptions (Gemini)

`src/core/ai.js`.

- Request: `POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent`, header `x-goog-api-key`, `responseMimeType: application/json`, `temperature: 0.2`. One request covers all the work drafts of a day.
- **What it is asked about.** The renderer sends the work drafts you have not edited, each with `split: true` unless you changed something in its session. The parts of an unchanged session are joined back into one session the AI may split again (up to 5 pieces). Every other draft is asked about alone, with `maxPieces: 1`: the AI only rewrites its description and task.
- Per session it sends the project name, the time range, `maxPieces`, the branch names of its prompts (without main, master, dev, develop, staging, test), up to 80 items in time order (`{ id, at, type: prompt|commit, text, areas }`, prompt text cut to 220 characters and already redacted, up to 4 folders each), and, when the task is not fixed by a mapping, the active tasks (`taskChoices`: each with up to 5 descriptions you logged on it before, from your last 200 entries). It also sends up to 15 of your recent descriptions as style examples.
- **Picking the task** (`TASK_RULES`, also used by the merge): tasks usually name an area or module of the product; the AI weighs the folders the work changed, the commit scopes and words, the prompts and the branch names, and treats a task's past descriptions as examples of what belongs to it. It answers `null` only when nothing fits.
- The instructions: split only for clearly different features or areas; commits are the strongest signal, and commits about the same work are one piece; housekeeping (branches, stash, merge conflicts, pushing, "summarize") goes with the work it serves.
- Answer: `[{ session, pieces: [{ items, description, taskId|null }] }]`. `assignItems` gives each item to the first piece that lists it; items left out go with their nearest placed neighbour. `layoutGroups` then turns the pieces into times. A `taskId` not in the session's task list is replaced by the word-match guess.
- Result: `{ ids, parts }` per session. The renderer replaces the drafts in `ids` with `parts`, which keep the project, tags and tick of the first draft. It skips a session you changed while the AI was writing.
- **Models**: `settings.ai.model` (default `gemini-flash-latest`), then `settings.ai.fallbackModel` (default `gemini-flash-lite-latest`). Each model gets 2 attempts 1.5 s apart. A busy model, a rate limit, a network error or an unreadable answer moves on to the next model; 404 skips the model at once. 400, 401 and 403 stop right away.
- The renderer tells you when the fallback model wrote the descriptions, and never overwrites a description you typed. When every model is busy or out of free requests, it says so and the split by commits stays.

### Merging entries (`describeMerge`)

**Merge with AI**, next to Scan again on the Day page, opens a dialog listing the work entries not yet in Clockify (ticked or not). You pick two or more that are one piece of work.

- The request sends the project name, each entry's time and current description (so your own edits count), the commits made during them in time order with repeats removed (up to 60), the 10 folders the work changed most, the branch names, and the project's active tasks with their past descriptions when the longest entry's task is not fixed by a mapping. Prompts (up to 40) are sent only when there is no commit at all. Answer: `{ description, taskId|null }`; a task the project does not have becomes `null`.
- `mergeDrafts` in the renderer replaces the picked entries with one: it starts where the first starts and lasts as long as all of them together, so the time logged does not change. The longest entry gives the project, task (unless the AI picked one), folder and tick; tags are joined, evidence is combined. It is marked `touched` and `userEdited`, so **Write descriptions with AI** leaves it alone. If it now covers ticked entries that were between the picked ones, `settleOverlaps` (the same code as Fix times) moves them later.
- Without AI (off, no key, busy or failing), the merge still happens and the description is the entries' descriptions joined with `;`, with a toast asking you to edit it.

## Main process

`src/main/main.js`, in startup order:

1. `--lang=en-GB`, so dates and numbers are formatted the British way.
2. `migrateOldDataFolder()`: the app used to be called Worklog. It moves `%APPDATA%\Worklog` to `%APPDATA%\Workify` once, as a whole folder, because the encrypted keys depend on the `Local State` file next to them. Electron creates the new folder empty at startup, so it is removed first, and only if still empty. If the move fails, the old folder is used.
3. Single-instance lock. A second launch focuses the existing window.
4. On ready: load the settings (decrypting the keys), import `.env` in development, apply "start with Windows" (installed app only), register IPC, create the window (hidden with `--hidden`), create the tray, start the reminder timer and the update check.

**Window and tray**: closing the window hides it; Quit is in the tray menu. The first time it hides, a balloon says it is still running.

**Updates** (`updater.js`): in the installed app, electron-updater checks GitHub Releases 4 s after start and then every 6 hours. It reads `app-update.yml` (written into the package by electron-builder from `build.publish`) and then `latest.yml` of the newest release. Nothing downloads on its own (`autoDownload = false`).

| Status | Bar at the top of the window |
|---|---|
| `available` | "A new version of Workify is ready", the version you have, a "What's new" link to the release, **Later** and **Update now** |
| `downloading` | Progress bar with the percentage |
| `installing` | The download matched the SHA-512 in `latest.yml`. After 1.5 s Workify quits, the installer runs silently (`quitAndInstall(true, true)`) and starts Workify again. |
| `error` | Only for a failed download (a failed check stays quiet): the reason, **Try again**, and a link to download the installer from the release page |

**Later** hides the bar for that version until Workify restarts, so it is offered again the next time it opens. The renderer asks for the status when it starts, because a check can finish while the window is still hidden in the tray. In development the updater is off.

**Reminder**: checked every 30 s. It fires once per logical day, within an hour after `settings.reminder.time`, and only if nothing was sent to Clockify that day. Clicking the notification opens today.

## Renderer

`src/renderer/app.js` is one classic script with no framework. `api` is the preload bridge (a global, so it must not be redeclared), and `Shared` is `core/shared.js`, loaded with a `<script>` tag.

### State and rendering

```js
state = {
  tab,                   // 'day' | 'tracker' | 'settings'
  settings, catalog,     // from the main process
  date, plan, target,    // Day page
  loading, busy, open,   // spinners, 'ai' / 'push', expanded evidence rows
  form, detected,        // Settings form being edited, detected folders
  pickers,               // open state of popovers, by key
  tracker: { form, entries, page, hasMore, loading, refreshing, error, adding },
}
```

- `render()` rebuilds `<main>` from `state` and keeps the scroll position. Then it resizes the description textareas.
- Text inputs only update `state` while you type (`oninput`) and re-render on `change`, so typing is never interrupted.
- `renderTrackerList()` replaces only `#tracker-list`, so loading history never disturbs the entry bar.
- `loadDay()` uses a request counter, so an older plan that arrives late is ignored.
- `document.body.dataset.ready = '1'` marks the first complete render (used by the screenshot mode).

### Building blocks

| Function | What it is |
|---|---|
| `h(tag, props, ...children)` | Creates DOM elements. Strings become text nodes (never HTML). Children are added before props, so `<select value>` works. |
| `timeIn`, `parseHHMM` | 24-hour time field that accepts `9`, `930`, `9:30` |
| `durIn`, `Shared.parseDuration` | Duration field that accepts `1:30`, `1.5`, `1,5`, `90m`, `1h30`. A bare number up to 24 means hours. |
| `tagPicker(ids)` | `<details>` multi-select that edits the ids array in place |
| `datePickerFor(key, value, onPick, {max, today})` | Calendar popover. The week starts as in your Clockify profile. |
| `projectPicker(key, sel, onChange)` | Clockify-style popover with search, project colours and expandable tasks |
| `projectSelect`, `taskSelect` | Plain selects used in tables and Settings |
| `toast(msg, kind)` | Bottom-right message |

Popovers stop click propagation. A document-level click or Escape closes any open popover (`closePopovers`).

### Views

- **Day** (`renderDay`): header with date navigation, **Merge with AI** (`openMerge`, a dialog in `#modal`) and Scan again, summary (work, waiting, already in Clockify, total, and a target band for the min–max range), warnings, the drafts table (colour edge per project, time / duration, project / task, description textarea, tags, evidence), entries already in Clockify, and a sticky action bar ("Write descriptions with AI", "Send").
- **Tracker** (`renderTracker`): a **Refresh** button in the header, the manual entry bar (description, project picker, tags, start–end, date, duration, Add), then history grouped by week and day with totals, "Use again" and delete on each row, and Newer / Older paging (50 per page). An end time before the start means the next day. Refresh (`refreshTracker`) fetches the catalog again (`catalog:get` with `refresh`) and then the page you are on, to pick up changes made in Clockify itself. It leaves the Day page's plan alone.
- **Settings** (`renderSettings`): Clockify, waiting task, tags, your day, session rules, sources, project folders (mapping table and detection), excluded folders, Gemini, reminder and startup. It edits `state.form` and saves on "Save settings".

## Settings and stored data

Stored in `%APPDATA%\Workify\`:

| File | Content |
|---|---|
| `settings.json` | `defaults.js` deep-merged with your changes. `clockify.apiKey` and `ai.apiKey` are stored as `enc:<base64>` (Electron `safeStorage`, Windows DPAPI), or `raw:` if encryption is unavailable. |
| `ledger.json` | `{ draftId: { clockifyId, at } }` for every draft sent, so a day is not sent twice |

Main settings groups (see `src/core/defaults.js`):

| Key | Default | Meaning |
|---|---|---|
| `day.startHour` | `5` | A logical day runs 05:00 → 05:00 |
| `day.targetHours` / `minHours` / `maxHours` | `7.25` / `7` / `7.5` | Waiting fills up to the target; the total is coloured against the range |
| `day.workStart` | `10:00` | Where waiting goes on a day with no work |
| `sessions.*` | 45 / 10 / 30 / 10 / 15 / 5 | Gap, lead, commit lead, tail, minimum, rounding (minutes) |
| `waiting` | learned | Project, task and description of the filler entry |
| `tags.work` / `tags.waiting` | learned | Default tags; `learned` stops re-learning |
| `mappings[]` | `[]` | `{ path, projectId, taskId ('' = automatic), ignore }`. `ignore: true` means an excluded folder. |
| `sources` | all on | Claude Code, Cursor, git |
| `authorEmails` | `[]` | Extra commit emails besides each repository's `user.email` |
| `ai` | on | Enabled, auto-describe, key, model, fallback model |
| `reminder` | `18:00` | End-of-day notification |

## Security

- The renderer runs with `contextIsolation: true`, `sandbox: true` and `nodeIntegration: false`. The CSP is `default-src 'self'`, with no inline scripts or styles.
- All dynamic text, including prompts, goes into the DOM as text nodes. `innerHTML` is never used.
- API keys stay in the main process. `settings:get` blanks them, and the renderer sends an empty field to mean "unchanged".
- Before prompt text is stored, shown or sent to Gemini, `redact()` removes things that look like secrets: provider key prefixes, JWTs, long hex or base64 strings, and `password=` / `token:` pairs.
- What Gemini receives: redacted prompt text, commit subjects, the folder paths the work changed (relative to the repository, never file contents or file names), branch names, task names, and descriptions from your own recent Clockify entries.
- External links open in the browser only when they are `https:`. The app never opens new windows.

## Testing and dev tools

- `npm test` runs `test/core.test.js`: session building, waiting placement, day boundaries, duration parsing, redaction, path normalisation, tag learning, subfolder merging, folder exclusion, settings merging, splitting a session (by commits, and by a canned Gemini answer with `fetch` stubbed), merging entries, and picking the task (folders from a throwaway git repository and a fake Claude Code transcript in the temp folder, what the AI is sent, the guess without AI). The tests touch no network and no real data.
- `scripts/dry-run.cjs <date>` prints the plan of a day from your real data, with no UI. It sends nothing.
- **Screenshot mode** for checking the UI without clicking:

  ```powershell
  $env:WORKIFY_SNAPSHOT = "C:\path\shot.png"   # save a PNG once the page is ready, then quit
  $env:WORKIFY_DATE = "2026-12-09"             # optional: day to open
  $env:WORKIFY_TAB = "tracker"                 # optional: day | tracker | settings
  $env:WORKIFY_EVAL = "document.title"         # optional: run JS before the shot and print the result
  npx electron .
  ```

  It waits up to 60 s for `data-ready`, forwards renderer console messages, and never creates the tray. The window is visible while it runs. `WORKIFY_EVAL` may return a promise; it is awaited.
- **Testing updates.** Set `WORKIFY_UPDATE_TEST` to an update config file, for example a generic feed on a local server:

  ```yaml
  provider: generic
  url: http://127.0.0.1:8080/        # serves latest.yml and the installer it names
  updaterCacheDirName: workify-updater-test
  ```

  The updater then runs in development too (also in screenshot mode). It checks, downloads and verifies, and stops at `installing` without installing anything. Delete `%LOCALAPPDATA%\workify-updater-test` afterwards.

## Building

`npm run dist` uses electron-builder (NSIS, x64, `--publish never`) and produces, in `dist/`:

- `Workify-Setup-<version>.exe`, the installer (`nsis.artifactName`)
- `Workify-Setup-<version>.exe.blockmap`, which lets later updates download only the changed blocks
- `latest.yml`, the version, file name, size and SHA-512 that the installed apps read

The package contains `src/`, `assets/`, `package.json` and the production `node_modules` (electron-updater). There are no native modules to rebuild.

**Releasing a version:** set the version (`npm version <x.y.z> --no-git-tag-version`), run `npm run dist`, commit and push, then create the GitHub release with the tag `v<x.y.z>` and upload **all three files**. Without `latest.yml` the installed apps do not see the release. Installs of 0.1.0 and 0.2.0 have no updater, so they need the new installer once by hand. The installer is not code-signed, so Windows SmartScreen asks for confirmation ("More info → Run anyway").

## Gotchas

- **Clockify tasks**: `GET /projects/{id}/tasks` returns 403 for non-admin members. Use `projects?hydrated=true`, which embeds the tasks.
- **Time inputs**: `<input type="time">` follows the Windows clock format (often AM/PM) whatever the app language, so the app uses its own 24-hour text fields.
- **safeStorage**: Electron 45 deprecates the synchronous `safeStorage` calls. `store.js` uses the `…Async` versions.
- **Renderer globals**: `contextBridge` defines `api` on `window`. Declaring `const api` in `app.js` throws "Identifier 'api' has already been declared".
- **Overlaps**: hand-edited durations can overlap. The Day page marks them and warns before sending, but does not block, because Clockify accepts overlapping entries. Next to each mark, **Fix times** (`fixOverlaps`, using `shared.removeOverlaps`) moves the ticked entries later, in start order, each to the first free time from its own start, so nothing overlaps. Every duration stays the same, entries already in Clockify never move, and an automatic waiting entry is placed again afterwards (one edited by hand moves like the others). If an entry would then end after the day ends, it says so.
- **Logical day vs calendar day**: the Day page uses the 05:00 logical day. The Tracker page and its history use calendar dates, as Clockify does.
