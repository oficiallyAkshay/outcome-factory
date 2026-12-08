# compare

```bash
outcome-factory compare [--lane <id>] [--since <date>] [--json]
```

Prints each lane's cutover gates for the engine and for the worker it replaces (the incumbent): done, stopped, owner stops per 100 done, median hours to merge, and failures by kind. The last line says whether the gate is met. Without `--lane` every lane and pool is shown; `--since` counts only work started on or after that date.

Run a lane `plan-only` first: it records what it would start and writes nothing outside. The engine's side comes from its own runs in the lane; the incumbent's from a JSON lines file named in the config:

```json
"cutover": { "incumbent": "incumbent.jsonl", "minDone": 20 }
```

One line per ticket: `{ "ticket", "outcome": "done" | "stopped" | "failed", "kind"?, "stops"?, "opened", "merged"? }`. `kind` is the error kind of a failure, `stops` the times the worker stopped to ask its owner, `opened` when it took the ticket and `merged` when its work merged (ISO time or milliseconds). Only tickets the engine placed in the lane count.

The gate is met when both sides have at least `minDone` done (20 by default) and the engine's owner stops per 100 done, median time to merge and failures of each kind per done are no worse than the incumbent's. `POST /api/lanes/:id` with mode `live` checks it. With no `incumbent` file the incumbent has no done tickets, so the gate is not met and a lane goes live only with `force`.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
