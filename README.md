# Outcome Factory

Your taste, at full scale. More ideas than hours: write a goal, and Outcome Factory breaks it into what done means, works on its own until each line is met, and asks you only what only you can decide.

- **Your order holds.** Goals run in the order you rank them. Only what a goal is blocked on jumps the line, for that goal.
- **It picks up where it stopped.** A finished step never runs again, through sleep, crashes, restarts and spent accounts.
- **It asks, you decide.** A question comes with options and a recommendation. Only the branch that needs your answer waits.
- **Bring your own tools.** Your tracker, your code host, your coding agents, your chat, on your machine.
- **Small enough to read.** About 2,900 lines in 30 files, no dependencies.

## How it works

An engine for outcomes. You put goals in as tickets; it runs agentic workflows on them until each goal is met.

- **Work tracker** (Linear now) holds what a ticket is: title, text, parent, blockers, order.
- **Work database** (SQLite, WAL) holds what the engine does with each ticket, in 5 tables: tickets, entries, runs, steps, events. Questions, answers, findings, proof and stage changes are typed entries.
- **Readiness check** is plain code: a ticket is ready when its blockers are done and no question waits.
- **Lanes** share slots. A lane below its minimum gets a slot first, then the highest-ranked lane below its maximum. A blocker borrows the rank of the higher lane it holds up. A lane may cap each outcome (`outcomeMax`: a number, or a map of outcome to number) and age waiting work (`aging: { after, boost }`: a ticket gains `boost` rank for each `after` ms it stays ready). A blocker cycle is reported, never followed.
- **Jobs** are typed runbooks of `code`, `agent`, `wait` and `workflow` steps. A finished step never runs again. The merge is part of the build job.
- **Workflows** are the formulas. They compose runbooks, call other workflows, take parameters with defaults (`{{name}}` in text), and file tickets in the tracker with blockers between them (`files`). Cycles are refused. The engine ships no runbooks; your config repository fills the runbook slots, and `"code": "./steps.mjs"` in the config adds your own code steps and wait checks.
- **Questions** run over many rounds, with no timers. A note is read for what it asks.
- **Adapters**: tracker (Linear), GitHub (`gh`), coding agent (any CLI; Claude Code by default), chat (webhook), platform (macOS launchd, Linux systemd).

## Start

```bash
npx outcome-factory init my-config      # writes a config, runbooks, a workflow and index files
cd my-config && edit outcome-factory.json
outcome-factory tick                    # pull the tracker once and start ready work
outcome-factory serve                   # API on 127.0.0.1:7420 and the controller loop
outcome-factory service                 # start at login (launchd or systemd)
outcome-factory schema check runbooks/*.json  # check files against schemas/; prints path: message, exits 1 on errors
outcome-factory runbook check           # every named step, wait, runbook and file blocker exists; no cycles
outcome-factory workflow plan ship --param version=2   # dry run: the tree and the tickets it would file
```

Node 22.5 or newer. No dependencies.

## API

`GET /api/tickets`, `GET /api/tickets/:id`, `GET /api/runs`, `GET /api/lanes`, `GET /api/next`, `POST /api/events` (Bearer `OF_TOKEN`).

## Website

`site/` is the public website: static files, no build step. Serve the folder with any static server to preview it. `node site/facts.mjs` recounts the engine's lines into `site/facts.json`, which the page reads, so the size it shows stays real.

## License

MIT
