# status

```bash
outcome-factory status [--json]
```

Prints the ticket count by stage and what would start next, and how long ago the last tick finished. When a tracker pull or push is failing, it adds one line per failing call with the last error, how many times in a row it failed and when it last worked. Each engine fault on record (a failed boot, or any live alarm except a tracker one: a tick that throws, a failed config reload or snapshot, a job that cannot load, a tick that does not finish, a dropped event, a merge that could not be disarmed) adds a `fault:` line. When the config says `paused`, one `paused:` line says so. Each To Do ticket under an outcome that no work stream runs, held for more than a day, adds one `no line:` line with the `stream:` label that ties it to a line. With `adapters.agent.burst` ([lanes](lanes.md)), a `burst` line shows the open burst or how far the count has come, and a `burst streak:` line the remote runs in a row that ended well, and a `burst cells:` line the runs that ended done on a burst cell.

| Flag | What it does |
| --- | --- |
| `--json` | Print JSON: `{ engine, paused, stages, next, screen, tickAgeMs, faults, noLine, tracker, burst }`; `tracker` appears once a tracker call has run. `burst` appears with `adapters.agent.burst`: `{ streak, open, stopped, cellDone }`, where `streak` counts the runs in a row on the remote host that ended done (a build also pushed its branch), `open` is the open burst or `null`, `stopped` is why the burst is stopped (`by hand` or `cost`) or `null`, and `cellDone` is `{ count, last }`: the runs that ended done on a burst cell, all bursts together, and the last 10 run ids. |

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
