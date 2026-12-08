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
- **Work database** (SQLite, WAL) holds what the engine does with each ticket, in 5 tables: tickets, entries, runs, steps, events. Questions, answers, findings, proof and stage changes are typed entries.
- **Readiness check** is plain code: a ticket is ready when its blockers are done and no question waits.
- **Lanes** share slots. A lane below its minimum gets a slot first, then the highest-ranked lane below its maximum. A blocker borrows the rank of the higher lane it holds up. A lane may cap each outcome (`outcomeMax`: a number, or a map of outcome to number) and age waiting work (`aging: { after, boost }`: a ticket gains `boost` rank for each `after` ms it stays ready). A blocker cycle is reported, never followed.
- **Jobs** are typed runbooks of `code`, `agent`, `wait` and `workflow` steps. A finished step never runs again. The merge is part of the build job.
- **Workflows** are the formulas. They compose runbooks, call other workflows, take parameters with defaults (`{{name}}` in text), and file tickets in the tracker with blockers between them (`files`). Cycles are refused. The engine ships no runbooks; your config repository fills the runbook slots, and `"code": "./steps.mjs"` in the config adds your own code steps and wait checks.
- **Questions** run over many rounds, with no timers. A note is read for what it asks.
- **Adapters**: tracker (local board, Linear), GitHub (`gh`), coding agent (any CLI; Claude Code by default), chat (webhook), platform (macOS launchd, Linux systemd).

The HTTP API is in [docs/api.md](../docs/api.md), with the full contract in [docs/openapi.json](../docs/openapi.json).

## Order of work

1. Branch from main.
2. `npm test` must pass, and `node scripts/leak-scan.mjs` must print a clean scan.
3. Open a pull request. The `gate` check must be green before it merges.

## Repository workflows

Each one has a guide under [docs/guides](../docs/guides/).

| Workflow | What it does |
| --- | --- |
| gate | Tests on Linux and macOS, Node 22 and 24, the leak scan and a pack dry run. One check name for branch rules: the `gate` job needs every other job, always reports, and only the GitHub Actions app can satisfy it. A run on main is never cancelled. `tests/ci-gate.test.mjs` locks these rules. |
| release | On a version bump in package.json, tags the version and makes a GitHub release. Publishing to npm is a hand step. |
| pages | Deploys the website in `site/` to GitHub Pages, with the repository numbers beside the page. |
| clonometer | Counts clones every hour into the `badges` branch. Needs the `TRAFFIC_TOKEN` secret. |
| footfall | Turns the clone ledger into the numbers file on the `footfall` branch, once a day. |

## The website

`site/` is the public website: static files, no build step. Serve the folder with any static server to preview it. `node site/facts.mjs` recounts the engine's lines into `site/facts.json`, which the page reads, so the size it shows stays real.

## The README picture

`assets/readme/hero.png` is the website's finished run, captured by `node scripts/readme-shot.mjs <out.png> 3000 end` while the site is served on port 4321.

## Badge recipes

| Badge | Address |
| --- | --- |
| Licence | `https://img.shields.io/badge/license-MIT-2f6f4e?logo=opensourceinitiative&logoColor=white` |
| npm version | `https://img.shields.io/npm/v/outcome-factory?logo=npm&logoColor=white` |
| npm downloads | `https://img.shields.io/npm/dw/outcome-factory?logo=npm&logoColor=white` |
