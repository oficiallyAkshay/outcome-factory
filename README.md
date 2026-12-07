# Outcome Factory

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
outcome-factory shadow old-order.json   # compare another worker's order with this one, now
outcome-factory shadow report --old old-order.json --since 7d --out shadow.md
outcome-factory schema check runbooks/*.json  # check files against schemas/; prints path: message, exits 1 on errors
outcome-factory runbook check           # every named step, wait, runbook and file blocker exists; no cycles
outcome-factory workflow plan ship --param version=2   # dry run: the tree and the tickets it would file
```

Node 22.5 or newer. No dependencies.

## Cut over lane by lane

Shadow mode lets you move work from an old worker to this engine one lane at a time, with proof at each step.

1. **Mark the lane.** Add `"shadow": true` to the lane in `outcome-factory.json`. A shadow lane gets no slots: the engine starts no job in it, but its tickets stay in it, so no other lane takes them. The old worker keeps doing that work.
2. **Let it record.** Each `tick` (and each `serve` loop) stores the order the engine would start the shadow lanes' ready tickets in. `outcome-factory shadow record` stores one on demand.
3. **Export the old order.** Write the order the old worker starts tickets in as JSON: a list of ids, or of `{ "id": "T-1", "reason": "oldest blocker" }` objects, bare or under `"order"`.
4. **Read the report.** `outcome-factory shadow report --old old-order.json --since 7d --out shadow.md` compares the newest snapshot with the export and lists every snapshot since then. It gives the first pick, positions that agree, Kendall tau, top-k overlap (`--k`, default 10), the tickets only one side has, and one row per ticket with the reason on each side.
5. **Read ties as agreement.** Tickets that tie on the engine's sort keys (lane rank, borrowed rank, work held up) agree in any order; only the ticket id breaks such a tie. The report gives the strict figures too, so you can see how much of the gap is ties.
6. **Cut over.** When the figures hold over the window and each real disagreement has a reason you accept, stop the old worker for that lane and remove `"shadow": true`. Then take the next lane.

## API

`GET /api/tickets`, `GET /api/tickets/:id`, `GET /api/runs`, `GET /api/lanes`, `GET /api/next`, `POST /api/events` (Bearer `OF_TOKEN`).

## License

MIT
