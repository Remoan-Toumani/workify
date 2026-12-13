# Workify

A Windows tray app that turns your day's Claude Code prompts, Cursor prompts and git commits into Clockify time entries. You review every entry before anything is sent.

How the code is put together: [docs/CODE_GUIDE.md](docs/CODE_GUIDE.md).

## Run and build

```
npm install
npm start          # run in development (reads CLOCKIFY_API_KEY / GEMINI_API_KEY from .env the first time)
npm test           # unit tests for session building and the waiting-time logic
npm run dist       # build the installer and latest.yml: dist/Workify-Setup-<version>.exe
```

`node --env-file=.env scripts/dry-run.cjs 2026-12-03` prints the plan for a day without the UI and without sending anything.

## How a day is built

1. **Collect.** Prompts from `~/.claude/projects/*/*.jsonl` (Claude Code) and from Cursor's `globalStorage/state.vscdb` (read-only, indexed lookups only). Your own commits on all branches of every repo seen that day or mapped in Settings.
2. **Group.** Each event belongs to a project folder: the deepest folder mapping in Settings, otherwise its git repository (worktrees resolve to the main repo). Events less than 45 minutes apart form one session. A session starts 10 minutes before its first prompt (30 before a commit) and ends 10 minutes after its last event. Sessions of different projects are made not to overlap.
3. **Fill.** "Waiting for tasks" tops the day up to the target (7.25 h by default, range 7 to 7.5 h). It goes right after the last entry, or before the first one if it would run past the end of the day. A day runs 05:00 to 05:00, so late-night work counts for the evening before.
4. **Describe.** Without AI, the description is the commit subjects or the first prompt, and the task is matched by name or taken from your last entry in that project. With a Gemini key, Gemini writes the description and picks the task. To pick the task it also looks at the folders the work changed, the branch, and what you logged on each task before. Only redacted prompt starts, commit subjects, folder paths, branch names and your own past descriptions are sent, never code. If the day ends up in more entries than you want, **Merge with AI** joins the ones you pick into one and writes its description from their descriptions and commits.
5. **Send.** Nothing goes to Clockify until you press Send. Entries that overlap something already in Clockify, or that were sent before, start unticked.

## Where things are stored

`%APPDATA%\Workify\settings.json` holds your settings; the API keys in it are encrypted with Windows DPAPI. `ledger.json` next to it remembers which entries were already sent.
