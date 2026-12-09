# status

```bash
outcome-factory status [--json]
```

Prints the ticket count by stage and what would start next, and how long ago the last tick finished. When a tracker pull or push is failing, it adds one line per failing call with the last error, how many times in a row it failed and when it last worked. Each engine fault on record (a failed boot, a tick that throws, a failed config reload or snapshot, a job that cannot load, a tick that does not finish) adds a `fault:` line.

| Flag | What it does |
| --- | --- |
| `--json` | Print JSON: `{ engine, stages, next, screen, tickAgeMs, faults, tracker }`; `tracker` appears once a tracker call has run. |

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
