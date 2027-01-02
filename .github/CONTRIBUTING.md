# Contributing to Outcome Factory

This page is for the person or agent who changes the engine. The [README](../README.md) is for the person deciding whether to use it.

## Install and first run

Node 22.13 or newer. No dependencies.

```bash
npx outcome-factory init my-config      # writes a config, runbooks, a workflow and index files
cd my-config && edit outcome-factory.json
outcome-factory tick                    # pull the tracker once and start ready work
outcome-factory serve                   # API on 127.0.0.1:7420 and the controller loop
outcome-factory service                 # start at login (launchd or systemd)
```

Every command has its own page under [docs/reference](../docs/reference/).

## How the pieces fit

An engine for outcomes. You put goals in as tickets; it runs agentic workflows on them until each goal is met.

- **Work tracker** (the local board by default, or Linear) holds what a ticket is: title, text, parent, blockers, order.
- **Work database** (SQLite, WAL) holds what the engine does with each ticket, in SQLite tables (tickets, entries, runs, steps, events, outcomes, blobs, lessons and others; `src/db.mjs` lists them in its header). Questions, answers, findings, proof and stage changes are typed entries.
- **Readiness check** is plain code: a ticket is ready when its blockers are done and no question waits.
- **Lanes** are rows with a filter (repositories or teams) and a fixed slot count; one catch-all lane takes the rest. Inside a lane, free slots go by outcome order, and a pool runs only the jobs it lists. See `src/lanes.mjs` and `src/router.mjs`.
- **Jobs** are typed runbooks of `code`, `agent`, `wait` and `workflow` steps. A finished step never runs again. The merge is part of the build job.
- **Landing** is the agent's own work, through to the merge. The agent that writes a change pushes it, opens its pull request, waits for its checks with a command that returns when a check changes, acts on the first failed job, fixes red checks and conflicts, and merges the pull request itself. It keeps its slot until the merge, on every machine, and ends its turn only when the pull request is merged or it is blocked on something it cannot do. The engine runs no check again and does not merge for an agent that is alive; when the agent's process is lost, the engine starts an agent again on the same branch with the state of the pull request. Work for the owner's look lands only after his yes, and an agent that waits for it gives up its slot (`src/landing.mjs`).
- **Workflows** are the formulas. They compose runbooks, call other workflows, take parameters with defaults (`{{name}}` in text), and file tickets in the tracker with blockers between them (`files`). Cycles are refused. The engine ships no runbooks; your config repository fills the runbook slots, and `"code": "./steps.mjs"` in the config adds your own code steps and wait checks.
- **Questions** run over many rounds, with no timers. A note is read for what it asks.
- **Adapters**: tracker (local board, Linear), GitHub (`gh`), coding agent (any CLI; Claude Code by default), chat (webhook), platform (macOS launchd, Linux systemd).

The HTTP API is in [docs/api.md](../docs/api.md), with the full contract in [docs/openapi.json](../docs/openapi.json).

## Order of work

1. Branch from main.
2. Run no test suite on your machine. You may run the one test file you are writing. CI runs everything. `PR_BODY="<the pull request body>" npm run prepush` must pass: it runs a leak scan (the repo-checks workflow runs it in CI, not the gate) and the kind check of the body, with the gate's messages for the kind, and checks that each changed code file parses, in seconds (`git config core.hooksPath scripts/hooks` runs it on each push). `npm test -- <file>` runs a test file through `scripts/test.mjs`, which keeps the load light: at most 4 processes, low priority, one temp folder deleted at the end, and no repeat of a run that already passed on the same code (`OF_TEST_AGAIN=1` repeats it).
3. Open a pull request with one line `Kind: feature` (it gives an app user or a developer using the public API more power) or `Kind: fix` (fixes and internal work). The `gate` check must be green before it merges; it fails a pull request with no kind. A feature also needs its note: `Title: <2 to 6 words>`, `Note: <one sentence>` and `Picture: <a drawn .svg>` (see [the release guide](../docs/guides/release.md)). The gate runs the pinned Shipsheet step on it and holds the note to the checks of [the release note guide](../docs/design/illustrations.md); a change file under `.shipsheet/changes/` does the work of the lines. Its changelog entry is the developer text of its change file there, never a line in `docs/changelog.md` and no new file in the closed [docs/changes](../docs/changes/README.md): two open pull requests then never conflict on it.

## Repository workflows

Each one has a guide under [docs/guides](../docs/guides/).

| Workflow | What it does |
| --- | --- |
| gate | Tests on Linux and macOS (a pull request on Node 22, main on 22 and 24 on Linux and 24 on macOS), a pack dry run and, on a pull request, its change file and a feature's note (checked by Shipsheet, the note against [docs/plain-writing.md](../docs/plain-writing.md)). One check name for branch rules: the `gate` job needs every other job, always reports, and only the GitHub Actions app can satisfy it. On main one run goes to its end, and only the newest commit waits behind it. `tests/ci-gate.test.mjs` locks these rules. |
| repo-checks | One job, one step for each tool, named as the tool: zizmor, actionlint, spillproof, osv-scanner (blocks only a hole the pull request adds), lychee (links between our own files), knip, shellcheck and publint block; lychee-outside and jscpd only warn. Every step runs even after a failure. The tools are pinned in `.github/tools` and by commit, and Dependabot raises them. `tests/repo-checks.test.mjs` locks the shape. |
| codeql | A CodeQL scan of the JavaScript on main, after a merge and once a week. It warns and never holds a merge. |
| release | On every merge to main that changes the engine, tags the next version and makes a GitHub release that installed engines pick up. Any feature merged since the newest tag raises the minor, else the patch (Shipsheet, release mode). The release opens with the notes of those features and carries the notes feed, `notes.json`, with them on top (`scripts/release-switch.mjs` carries the held notes and packs the feed). Publishing to npm is a hand step. |
| pages | Deploys the website in `site/` to GitHub Pages, with the repository numbers beside the page. |
| clonometer | Counts clones every hour into the `badges` branch. Needs the `TRAFFIC_TOKEN` secret. |
| footfall | Turns the clone ledger into the numbers file on the `footfall` branch, once a day. |

## The website

`site/` is the public website: static files, no build step. Serve the folder with any static server to preview it.

## The README picture

`assets/readme/hero.png` is the website's finished run, captured by `node scripts/readme-shot.mjs <out.png> 3000 end` while the site is served on port 4321.

## The demo workspace

A capture of the real app runs against a made-up board, never a real one. `node scripts/demo.mjs [folder] [--port n] [--web <app folder>]` makes the folder (a new temporary one when none is named), seeds it with invented outcomes, tickets, runs and two open questions, and serves the engine on port 7499 with the API token `demo`. The engine starts no work there, and its agent is a command that does nothing, so the board stays the same and costs nothing. It keeps its own engine home in the folder, so it runs beside a real engine.

`node scripts/motion.mjs --ticket <id> --url <page> [--do <script>]... [--seconds n] [--db <engine db>]` records the real app doing a feature on that board: a silent MP4 loop of up to 6 seconds. A developer feature passes `--command "<cmd>"` in place of `--url`, and its command and output are recorded. A capture longer than 6 seconds or with an audio track is refused. When the capture fails, a still ships; when the still fails too, the feature ships type only. Each fallback raises an alarm on the ticket in the engine database named by `--db`. Files go in `.motion/`, which git ignores; they ship with the release. It needs Chrome (or `CHROME=<path>`) and ffmpeg.

## Badge recipes

| Badge | Address |
| --- | --- |
| Licence | `https://img.shields.io/badge/license-MIT-2f6f4e?logo=opensourceinitiative&logoColor=white` |
| npm version | `https://img.shields.io/npm/v/outcome-factory?logo=npm&logoColor=white` |
| npm downloads | `https://img.shields.io/npm/dw/outcome-factory?logo=npm&logoColor=white` |
